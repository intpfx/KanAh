import { expect, test } from "bun:test";
import { saveHls } from "./cache-hls";

const root = new URL("https://media.example.test/api/media/this-session/root.m3u8");
const vod = (...parts: string[]) => ["#EXTM3U", "#EXT-X-TARGETDURATION:4", ...parts, "#EXT-X-ENDLIST"].join("\n");
const master = (...uris: string[]) => ["#EXTM3U", ...uris.flatMap(uri => ["#EXT-X-STREAM-INF:BANDWIDTH=10000", uri])].join("\n");

function fixture(files: Record<string, string> = {}) {
  const saved = new Map<string, string>();
  const requested: string[] = [];
  const read = async (url: URL) => {
    const name = url.pathname.split("/").pop()!;
    requested.push(name);
    if (!Object.hasOwn(files, name)) throw new Error("unexpected request: " + name);
    return new Response(files[name]);
  };
  const write = async (name: string, response: Response) => {
    if (name.endsWith(".m3u8")) expect(response.headers.get("Content-Type")).toBe("application/vnd.apple.mpegurl");
    saved.set(name, await response.text());
  };
  const save = (top: string) => saveHls(root, new Response(top), read, write);
  return { read, write, save, saved, requested };
}

test("stores one AVC variant, its selected renditions and shared byte-range assets using local paths", async () => {
  const { save, saved, requested } = fixture({
    "sub.m3u8": vod("#EXTINF:4,", "captions.vtt"),
    "audio.m3u8": vod("#EXTINF:4,", "a.aac"),
    "avc.m3u8": vod(
      '#EXT-X-KEY:METHOD=AES-128,URI="key",KEYFORMAT="identity"',
      '#EXT-X-MAP:URI="clip.m4s",BYTERANGE="4@0"',
      "#EXTINF:4,", "#EXT-X-BYTERANGE:4@4", "/api/media/this-session/clip.m4s",
      "#EXT-X-KEY:METHOD=NONE", "#EXTINF:4,", "#EXT-X-BYTERANGE:4@8", "clip.m4s",
      '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="later.ts"',
    ),
    "captions.vtt": "WEBVTT", "a.aac": "a", key: "0000000000000000", "clip.m4s": "init12345678",
  });
  await save([
    "#EXTM3U", "#EXT-X-VERSION:7",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="other",NAME="other",URI="unused.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="左,右",URI="audio.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="字幕",URI="sub.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=200000,CODECS="hvc1.1",RESOLUTION=1280x720', "other.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=100000,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="a",SUBTITLES="s"', "avc.m3u8",
  ].join("\r\n"));
  const index = saved.get("index.m3u8");
  expect(index).toContain('NAME="左,右",URI="list-1.m3u8"');
  expect(index).toContain('NAME="字幕",URI="list-2.m3u8"');
  expect(index).toContain("list-3.m3u8");
  expect(index).not.toContain("other");
  expect(saved.get("list-1.m3u8")).toContain("part-1.aac");
  expect(saved.get("list-2.m3u8")).toContain("part-2.vtt");
  const clip = saved.get("list-3.m3u8");
  expect(clip).toContain('URI="part-3.bin"');
  expect(clip).toContain('#EXT-X-MAP:URI="part-4.m4s",BYTERANGE="4@0"');
  expect(clip).toContain("#EXT-X-BYTERANGE:4@8\npart-4.m4s");
  expect(clip).not.toContain("later");
  expect(saved.get("part-4.m4s")).toBe("init12345678");
  expect(requested.filter(name => name === "clip.m4s")).toHaveLength(1);
  expect([...saved.values()].join("")).not.toContain("/api/media");
});

test("rejects foreign origins, other relay sessions and unsupported playlists before fetching assets", async () => {
  const { save, requested } = fixture();
  for (const manifest of [
    master("https://elsewhere.example/api/media/this-session/child.m3u8"),
    master("root.m3u8"),
    vod("/api/media/other/clip.ts"),
    vod("/api/cache/this-session/clip.ts"),
    vod('#EXT-X-MAP:URI="../other/init.mp4"', "a.ts"),
    vod('#EXT-X-KEY:METHOD=AES-128,URI="data:,123"', "a.ts"),
    vod('#EXT-X-KEY:METHOD=AES-128,URI="key",URI="other"', "a.ts"),
    vod('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"', "a.ts"),
    vod('#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="other",URI="key"', "a.ts"),
    vod("#EXT-X-GAP", "broken.ts"),
    "#EXTM3U\n#EXTINF:4,\nlive.ts",
    vod(),
  ]) await expect(save(manifest)).rejects.toThrow();
  expect(requested).toHaveLength(0);
});

test("refuses oversized and incomplete playlists and partial segment responses", async () => {
  const { read, write } = fixture();
  await expect(saveHls(root, new Response("x".repeat(2 * 1024 ** 2 + 1)), read, write)).rejects.toThrow("过大");
  await expect(saveHls(root, new Response(vod("a.ts"), { headers: { "Content-Length": "1000" } }), read, write))
    .rejects.toThrow("不完整");
  await expect(saveHls(root, new Response(vod("a.ts")), async () => new Response("x", { status: 206 }), write))
    .rejects.toThrow("完整读取");
});

test("bounds concurrency and waits for outstanding writes on failure without scheduling more", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let reads = 0, writes = 0, finished = 0;
  const pending = saveHls(root, new Response(vod(...Array.from({ length: 20 }, (_, i) => i + ".ts"))), async () => {
    reads++;
    return new Response("bytes");
  }, async name => {
    if (name.endsWith(".m3u8")) return;
    if (++writes === 4) {
      started.resolve();
      throw new Error("write failed");
    }
    await finish.promise;
    finished++;
  });
  await started.promise;
  expect(reads).toBe(4);
  finish.resolve();
  await expect(pending).rejects.toThrow("write failed");
  expect(finished).toBe(3);
  expect(reads).toBe(4);
});

test("direct HTTPS cache follows redirected manifest bases and counts only committed unique files", async () => {
  const root = new URL("https://source.example.test/token.m3u8");
  const redirect = (body: string, url: string) => Object.defineProperties(new Response(body), {
    url: { value: url }, redirected: { value: true },
  });
  const reads: string[] = [];
  const output = new Map<string, string>();
  const parts: number[][] = [];
  let interrupted = false;
  await saveHls(root, redirect(master("sub/stream.m3u8"), "https://edge.example.test/a/main.m3u8"),
    async url => {
      reads.push(url.href);
      if (url.pathname.endsWith(".m3u8")) return redirect(vod(
        '#EXT-X-MAP:URI="init.m4s"', "part.m4s?key=1", "part.m4s?key=1", "../b.ts",
      ), "https://static.example.test/media/hd/list.m3u8");
      return new Response("part");
    }, async (name, r) => {
      if (name === "part-2.m4s" && !interrupted) {
        interrupted = true;
        throw new TypeError("connection reset");
      }
      output.set(name, await r.text());
    }, { direct: true, onParts: (done, total) => parts.push([done, total]), retryWrite: e => e instanceof TypeError });
  expect(reads[0]).toBe("https://edge.example.test/a/sub/stream.m3u8");
  expect(reads).toContain("https://static.example.test/media/hd/init.m4s");
  expect(reads).toContain("https://static.example.test/media/b.ts");
  expect(reads.filter(uri => uri === "https://static.example.test/media/hd/part.m4s?key=1")).toHaveLength(2);
  expect(parts).toEqual([[0,3],[1,3],[2,3],[3,3]]);
  expect(output.size).toBe(5);
  expect(output.get("list-1.m3u8")).toContain("part-2.m4s");
  expect(Array.from(output.values()).join("")).not.toContain("https://");
});

test("direct playlists do not initiate downloads to local or credentialed addresses", async () => {
  const { read, write, requested } = fixture();
  for (const uri of ["http://x.example.test/s.ts", "https://name:secret@x.example.test/s.ts",
    "https://192.168.0.1/a", "https://localhost/a", "https://[::1]/a", "data:text/plain,no"]) {
    await expect(saveHls(root, new Response(vod(uri)), read, write, { direct: true })).rejects.toThrow();
  }
  expect(requested).toHaveLength(0);
});

test("resumes only the missing HLS resources across new relay sessions and rejects changed plans", async () => {
  const { read, write, requested } = fixture({ "a.ts": "body", "b.ts": "second", "c.ts": "third" });
  const signatures: string[] = [];
  const counts: number[] = [];
  async function run(session: string, playlist: string, keep?: string) {
    requested.length = 0;
    counts.length = 0;
    const next = new URL(root.href.replace("this-session", session));
    await saveHls(next, new Response(playlist), read, write, {
      async resume(digest, files) {
        signatures.push(digest);
        expect(digest).toMatch(/^[0-9a-f]{64}$/);
        return new Set(digest === keep ? files.slice(0, 1) : []);
      },
      onParts(count) { counts.push(count); },
    });
  }
  await run("first", vod("a.ts", "b.ts"));
  expect(counts).toEqual([0,1,2]);
  await run("second", vod("a.ts", "b.ts"), signatures[0]);
  expect(signatures[1]).toBe(signatures[0]);
  expect(requested).toEqual(["b.ts"]);
  expect(counts).toEqual([1,2]);
  for (const changed of [vod("b.ts", "a.ts"), vod("c.ts", "b.ts"), vod("#EXTINF:1,", "a.ts", "b.ts")]) {
    await run("third", changed, signatures[0]);
    expect(signatures.at(-1)).not.toBe(signatures[0]);
    expect(requested.length).toBe(2);
  }
});

test("direct resume distinguishes signed URLs, retries transient reads and identifies a refused part", async () => {
  const { write } = fixture();
  const url = new URL("https://media.example.test/manifest.m3u8");
  const hashes: string[] = [];
  const options = {
    direct: true,
    async resume(hash: string) { hashes.push(hash); return new Set<string>(); },
    retryWrite: (reason: unknown) => reason instanceof TypeError,
  };
  let reads = 0;
  await saveHls(url, new Response(vod("a.ts?sig=one")), async () => {
    if (++reads === 1) throw new TypeError("connection interrupted");
    return new Response("first");
  }, write, options);
  expect(reads).toBe(2);
  await expect(saveHls(url, new Response(vod("a.ts?sig=two")), async () => {
    reads++;
    throw new Error("HTTP 403");
  }, write, options)).rejects.toThrow(/第 1 个分片.*403/);
  expect(reads).toBe(3);
  expect(hashes[0]).not.toBe(hashes[1]);
});
