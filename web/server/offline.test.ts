import { expect, test } from "bun:test";

const { cachedMedia, dependencies, bindCast, localCastPath } = require("../offline.js") as {
  cachedMedia: (request: Request, storage: { match: (url: string, options: { cacheName: string }) => Promise<Response | undefined> },
    origin: string) => Promise<Response>;
  dependencies: (text: string, html: boolean) => string[];
  bindCast: (client: string, data: { type: string; token: string; id: string | null }, now: number) => void;
  localCastPath: (client: string, path: string, now: number) => string | undefined;
};

const origin = "https://example.test";
const id = "1b9a0b68-d966-4f48-947a-e84306b92074";
const prefix = "/__kanah_cache/" + id + "/";

function fixture(hls = false) {
  const path = prefix + (hls ? "index.m3u8" : "media.mp4");
  const files: Record<string, string> = {
    "complete.json": JSON.stringify({ id, path, size: 11, hls }),
    "media.mp4": JSON.stringify({ type: "video/mp4", size: 11, chunkSize: 4 }),
    "bytes-0": "abcd", "bytes-1": "efgh", "bytes-2": "ijk",
    "index.m3u8": "#EXTM3U\nlist-1.m3u8", "list-1.m3u8": "#EXTM3U\npart-1.ts", "part-1.ts": "abcdef",
  };
  const reads: string[] = [];
  const storage = {
    async match(url: string, options: { cacheName: string }) {
      expect(options.cacheName).toBe("kanah-media-v1-" + id);
      expect(url.startsWith(origin + prefix)).toBe(true);
      const name = url.slice((origin + prefix).length);
      reads.push(name);
      return files[name] ? new Response(files[name]) : undefined;
    },
  };
  const get = (name = path.slice(prefix.length), init?: RequestInit) =>
    cachedMedia(new Request(origin + prefix + name, init), storage, origin);
  return { files, get, reads };
}

test("direct cache responds to HEAD without reading media, then streams only the requested blocks", async () => {
  const { get, reads } = fixture();
  const head = await get(undefined, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("Content-Length")).toBe("11");
  expect(head.headers.get("Content-Type")).toBe("video/mp4");
  expect(head.body).toBeNull();
  expect(reads).toEqual(["complete.json", "media.mp4"]);

  const range = await get(undefined, { headers: { Range: "bytes=5-8" } });
  expect(range.status).toBe(206);
  expect(range.headers.get("Content-Range")).toBe("bytes 5-8/11");
  expect(range.headers.get("Content-Length")).toBe("4");
  expect(await range.text()).toBe("fghi");
  expect(reads.filter(name => name.startsWith("bytes-"))).toEqual(["bytes-1", "bytes-2"]);
  expect(await (await get()).text()).toBe("abcdefghijk");
});

test("cached byte ranges handle suffixes, open ends, malformed ranges and EOF", async () => {
  const { get } = fixture();
  for (const [range, value] of [["bytes=-3", "ijk"], ["bytes=9-", "jk"], ["bytes=9-89", "jk"]]) {
    expect(await (await get(undefined, { headers: { Range: range } })).text()).toBe(value);
  }
  for (const range of ["bytes=11-", "bytes=-0", "bytes=5-2", "bytes=-", "bytes=2-3,5-7", "nope"]) {
    const response = await get(undefined, { headers: { Range: range } });
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */11");
  }
});

test("HLS playlists and byte-range segments keep their playback types and reject active content", async () => {
  const { files, get } = fixture(true);
  const playlist = await get();
  expect(playlist.headers.get("Content-Type")).toBe("application/vnd.apple.mpegurl");
  expect(await playlist.text()).toContain("list-1.m3u8");
  expect(await (await get("list-1.m3u8")).text()).toContain("part-1.ts");
  const part = await get("part-1.ts", { headers: { Range: "bytes=1-3" } });
  expect(part.status).toBe(206);
  expect(part.headers.get("Content-Type")).toBe("video/mp2t");
  expect(await part.text()).toBe("bcd");
  files["part-2.html"] = "<html></html>";
  const unknown = await get("part-2.html");
  expect(unknown.headers.get("Content-Type")).toBe("application/octet-stream");
  expect(unknown.headers.get("Content-Security-Policy")).toContain("sandbox");
  expect(unknown.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect((await get("media.mp4")).status).toBe(404);
});

test("worker refuses foreign requests, unpublished media, metadata and raw chunk URLs", async () => {
  const { get, reads, files } = fixture();
  for (const name of ["complete.json", "bytes-1", "media.mp4?token=a", "index.js", "sub/media.mp4"]) {
    expect((await get(name)).status).toBe(404);
  }
  expect((await get(undefined, { method: "POST" })).status).toBe(405);
  expect((await get(undefined, { headers: { Origin: "https://other.test" } })).status).toBe(404);
  expect((await get(undefined, { headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(404);
  expect(reads).toEqual([]);
  delete files["complete.json"];
  expect((await get()).status).toBe(404);
  expect(reads).toEqual(["complete.json"]);
});

test("a truncated direct cache fails while streaming instead of returning a shorter file", async () => {
  const { get, files } = fixture();
  files["bytes-1"] = "a";
  await expect((await get()).text()).rejects.toThrow("缓存分块");
});

test("shell recognizes Bun production assets, including lazy HLS, without picking up APIs or other origins", () => {
  const page = '<link rel="stylesheet" href="/chunk-4bwbz6xw.css"><script type="module" src="/chunk-5dtexh3t.js"></script>' +
    '<script src="https://foreign.test/chunk-x.js"></script><script src="/api/media/123/chunk-y.js"></script>';
  expect(dependencies(page, true)).toEqual(["/chunk-4bwbz6xw.css", "/chunk-5dtexh3t.js"]);
  const js = 'import("./hls-zbwjyc60.js"); import("/api/chunk-a.js"); import("https://foreign.test/chunk-b.js")';
  expect(dependencies(js, false)).toEqual(["/hls-zbwjyc60.js"]);
});

test("only the sender resolves a live cast token locally, and removing a token restores network routing", () => {
  const token = crypto.randomUUID();
  const path = "/__kanah_cast/" + token + "/part-1.ts";
  const message = { type: "kanah-cast", token, id };
  const close = { ...message, id: null };
  expect(localCastPath("sender", path, 1)).toBeUndefined();
  bindCast("sender", { ...message, id: "../private" }, 2);
  expect(localCastPath("sender", path, 3)).toBeUndefined();
  bindCast("sender", message, 4);
  bindCast("other", close, 5);
  expect(localCastPath("sender", path, 6)).toBe(prefix + "part-1.ts");
  expect(localCastPath("other", path, 6)).toBeUndefined();
  expect(localCastPath("sender", path, 86_400_000)).toBeUndefined();
  bindCast("sender", message, 86_400_001);
  bindCast("sender", close, 86_400_002);
  expect(localCastPath("sender", path, 86_400_003)).toBeUndefined();
});
