import { expect, test } from "bun:test";
import { CacheReadError, readCacheMedia, useCacheSource } from "./cache-source";

const stream = { url: "https://video.example.test/show.m3u8", hls: true };
const signal = () => new AbortController().signal;

test("public readable HTTPS does not open a relay even if the relay would be refused", async () => {
  let count = 0;
  const relay = async () => { count++; throw new Error("HTTP 403"); };
  const result = await useCacheSource(stream, relay, signal(), async (root, direct) => {
    expect(root.href).toBe(stream.url);
    expect(direct).toBe(true);
    return "saved";
  }, () => {});
  expect(result).toBe("saved");
  expect(count).toBe(0);
});

test("custom headers and HTTP use the scoped relay only, CORS failure may fall back once", async () => {
  const relay = async () => { throw new Error("relay requested"); };
  let attempts = 0, retries = 0;
  const run = (source: { url: string; headers?: Record<string, string> }) =>
    useCacheSource(source, relay, signal(), async () => {
      attempts++;
      throw new CacheReadError("CORS");
    }, () => retries++);
  await expect(run({ ...stream, headers: { Referer: "https://video.example.test/" } })).rejects.toThrow("relay requested");
  await expect(run({ url: "http://video.example.test/file.mp4" })).rejects.toThrow("relay requested");
  expect(attempts).toBe(0);
  await expect(run(stream)).rejects.toThrow("relay requested");
  expect(attempts).toBe(1);
  expect(retries).toBe(1);
});

test("storage failures, unsupported formats and cancellation never switch transports", async () => {
  let relayCalls = 0;
  const relay = async () => { relayCalls++; return "/api/media/id/file"; };
  const ctrl = new AbortController();
  for (const reason of [new Error("DRM"), new DOMException("full", "QuotaExceededError")]) {
    await expect(useCacheSource(stream, relay, signal(), async () => { throw reason; }, () => {})).rejects.toBe(reason);
  }
  await expect(useCacheSource(stream, relay, ctrl.signal, async () => {
    ctrl.abort();
    throw new CacheReadError("CORS");
  }, () => {})).rejects.toThrow();
  expect(relayCalls).toBe(0);
});

test("surfaces relay errors without treating error pages or empty responses as video", async () => {
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, fetch(req) {
      requests++;
      if (req.url.endsWith("/html")) return new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
      if (req.url.endsWith("/empty")) return new Response(null, { status: 204 });
      return Response.json({ error: "来源返回 HTTP 403，请检查来源后重试" }, { status: 502 });
    },
  });
  try {
    const read = (path: string) => readCacheMedia(new URL(path, server.url), false, signal(), () => {});
    await expect(read("refused")).rejects.toThrow("HTTP 403");
    await expect(read("html")).rejects.toThrow("未返回可缓存");
    await expect(read("empty")).rejects.toThrow("未返回可缓存");
    expect(requests).toBe(3);
  } finally { await server.stop(true); }
});
