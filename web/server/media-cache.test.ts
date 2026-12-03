import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMediaCache } from "./media-cache";

const workspaces: string[] = [];
const origin = "http://localhost:3000";
const playlistType = { "Content-Type": "application/vnd.apple.mpegurl" };

async function fixture(data: Record<string, () => Response | Promise<Response>>) {
  const directory = await mkdtemp(join(tmpdir(), "kanah-cache-"));
  workspaces.push(directory);
  const requests: string[] = [];
  const cache = createMediaCache({
    directory,
    async load(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      return data[path]?.();
    },
  });
  return { directory, requests, cache };
}

function request(path: string, init?: RequestInit) {
  return new Request(origin + path, init);
}

function save(id: string, path: string) {
  return request("/api/cache", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, path }),
  });
}

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

test("direct media is published atomically and can be served after a restart with byte ranges", async () => {
  const path = "/api/media/source/episode.mp4";
  const { cache, directory } = await fixture({
    [path]: () => new Response("0123456789", { headers: { "Content-Type": "video/mp4" } }),
  });
  const response = await cache(save("episode", path));
  expect(response?.status).toBe(200);
  const info = { id: "episode", path: "/api/cache/episode/media.mp4", size: 10, hls: false };
  expect(await response?.json()).toEqual(info);
  const reopened = createMediaCache({ directory, load: async () => undefined });
  expect(await (await reopened(request("/api/cache/episode")))?.json()).toEqual(info);
  expect(await (await reopened(request(info.path)))?.text()).toBe("0123456789");

  const range = await reopened(request(info.path, { headers: { Range: "bytes=2-5" } }));
  expect(range?.status).toBe(206);
  expect(range?.headers.get("Content-Range")).toBe("bytes 2-5/10");
  expect(range?.headers.get("Content-Length")).toBe("4");
  expect(await range?.text()).toBe("2345");
  const suffix = await reopened(request(info.path, { headers: { Range: "bytes=-2" } }));
  expect(await suffix?.text()).toBe("89");
  const header = await reopened(request(info.path, { method: "HEAD" }));
  expect(header?.headers.get("Content-Length")).toBe("10");
  expect(header?.body).toBeNull();
  const invalidRange = await reopened(request(info.path, { headers: { Range: "bytes=20-" } }));
  expect(invalidRange?.status).toBe(416);
  expect(invalidRange?.headers.get("Content-Range")).toBe("bytes */10");
  expect((await reopened(request("/api/cache/episode", { method: "DELETE" })))?.status).toBe(200);
  expect((await reopened(request("/api/cache/episode", { method: "DELETE" })))?.status).toBe(200);
  expect((await reopened(request(info.path)))?.status).toBe(404);
});

test("HLS saves an AVC variant with its audio, encryption key, and shared byte-range resource", async () => {
  const prefix = "/api/media/signed";
  const paths = {
    master: prefix + "/master.m3u8",
    video: prefix + "/video.m3u8",
    audio: prefix + "/audio.m3u8",
    audioPart: prefix + "/audio.ts",
    videoPart: prefix + "/video.m4s",
    key: prefix + "/key",
  };
  const { cache, requests } = await fixture({
    [paths.master]: () => new Response([
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",DEFAULT=YES,NAME="左,右",URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,CODECS="hvc1.1.6.L120.90",RESOLUTION=1280x720',
      prefix + "/hevc.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="sound"',
      paths.video,
    ].join("\r\n"), { headers: playlistType }),
    [paths.video]: () => new Response([
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:5",
      `#EXT-X-KEY:METHOD=AES-128,URI="${paths.key}",IV=0x00000000000000000000000000000001`,
      `#EXT-X-MAP:URI="${paths.videoPart}",BYTERANGE="4@0"`,
      "#EXTINF:5,",
      "#EXT-X-BYTERANGE:4@4",
      paths.videoPart,
      "#EXT-X-ENDLIST",
    ].join("\n"), { headers: playlistType }),
    [paths.audio]: () => new Response([
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:5",
      "#EXTINF:5,",
      paths.audioPart,
      "#EXT-X-ENDLIST",
    ].join("\n"), { headers: playlistType }),
    [paths.audioPart]: () => new Response("audio"),
    [paths.videoPart]: () => new Response("initvide"),
    [paths.key]: () => new Response("0000000000000000"),
  });
  const response = await cache(save("hls", paths.master));
  expect(response?.status).toBe(200);
  const info = await response?.json();
  expect(info).toMatchObject({ id: "hls", path: "/api/cache/hls/index.m3u8", hls: true });
  const locally = (name: string) => cache(request("/api/cache/hls/" + name));
  const master = await (await cache(request(info.path)))?.text();
  expect(master).toContain('NAME="左,右",URI="list-1.m3u8"');
  expect(master).toContain("list-2.m3u8");
  expect(master).not.toContain("hevc");
  const audio = await (await locally("list-1.m3u8"))?.text();
  expect(audio).toContain("part-1.ts");
  expect(await (await locally("part-1.ts"))?.text()).toBe("audio");
  const video = await (await locally("list-2.m3u8"))?.text();
  expect(video).toContain('METHOD=AES-128,URI="part-2.bin"');
  expect(video).toContain('EXT-X-MAP:URI="part-3.m4s",BYTERANGE="4@0"');
  expect(video).toContain("#EXT-X-BYTERANGE:4@4\npart-3.m4s");
  expect(await (await locally("part-2.bin"))?.text()).toBe("0000000000000000");
  expect(await (await locally("part-3.m4s"))?.text()).toBe("initvide");
  expect(requests.filter((path) => path === paths.videoPart)).toHaveLength(1);
});

test("incomplete downloads remain invisible, clean up staging, and can be retried", async () => {
  const path = "/api/media/fixture/episode.mp4";
  let attempt = 0;
  const { cache, directory } = await fixture({
    [path]: () => {
      attempt++;
      if (attempt === 3) return new Response("video", { headers: { "Content-Type": "video/mp4" } });
      if (attempt === 2) return new Response("short", {
        headers: { "Content-Type": "video/mp4", "Content-Length": "10" },
      });
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        controller.error(new Error("abrupt end"));
      } }), { headers: { "Content-Type": "video/mp4" } });
    },
  });
  expect((await cache(save("retry", path)))?.status).toBe(502);
  expect((await cache(request("/api/cache/retry")))?.status).toBe(404);
  expect(await readdir(directory)).toEqual([]);
  expect((await cache(save("retry", path)))?.status).toBe(502);
  expect(await readdir(directory)).toEqual([]);
  expect((await cache(save("retry", path)))?.status).toBe(200);
});

test("compressed upstream media is stored with usable decoded byte ranges", async () => {
  const path = "/api/media/source/track.mp3";
  const compressed = Bun.gzipSync("0123456789");
  const { cache } = await fixture({
    [path]: () => new Response(compressed, { headers: {
      "Content-Type": "audio/mpeg",
      "Content-Encoding": "gzip",
      "Content-Length": String(compressed.byteLength),
    } }),
  });
  const info = await (await cache(save("compressed", path)))?.json();
  expect(info.size).toBe(10);
  const range = await cache(request(info.path, { headers: { Range: "bytes=1-3" } }));
  expect(range?.headers.get("Content-Encoding")).toBeNull();
  expect(await range?.text()).toBe("123");
});

test("concurrent saves of the same ID use one staged copy and serialize deletion", async () => {
  const path = "/api/media/fixture/audio.mp3";
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<Response>();
  const { cache, requests } = await fixture({
    [path]: () => {
      started.resolve();
      return finish.promise;
    },
  });
  const first = cache(save("song", path));
  await started.promise;
  const retry = cache(save("song", path));
  const pending = await cache(request("/api/cache/song"));
  expect(pending?.status).toBe(202);
  expect(await pending?.json()).toEqual({ id: "song", pending: true });
  expect((await cache(request("/api/cache/song", { method: "DELETE" })))?.status).toBe(409);
  finish.resolve(new Response("audio", { headers: { "Content-Type": "audio/mpeg" } }));
  expect(await (await first)?.json()).toEqual(await (await retry)?.json());
  expect(requests).toEqual([path]);
});

test("live playlists, oversize media, and paths outside the media routes are rejected", async () => {
  const { cache, requests, directory } = await fixture({
    "/api/media/fixture/live.m3u8": () => new Response("#EXTM3U\n#EXTINF:5,\nlive.ts\n", { headers: playlistType }),
    "/api/media/fixture/large.mp4": () => new Response("large", {
      headers: { "Content-Type": "video/mp4", "Content-Length": String(2 * 1024 ** 3 + 1) },
    }),
  });
  expect((await cache(save("live", "/api/media/fixture/live.m3u8")))?.status).toBe(422);
  expect((await cache(save("large", "/api/media/fixture/large.mp4")))?.status).toBe(413);
  expect((await cache(save("invalid", "//elsewhere.example/path")))?.status).toBe(400);
  expect((await cache(save("invalid", "/api/media/../../private")))?.status).toBe(400);
  expect((await cache(save("../escape", "/api/media/fixture/large.mp4")))?.status).toBe(400);
  expect(requests).toEqual(["/api/media/fixture/live.m3u8", "/api/media/fixture/large.mp4"]);
  expect(await readdir(directory)).toEqual([]);
});
