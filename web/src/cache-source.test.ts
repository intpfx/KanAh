import { expect, test } from "bun:test";
import { CacheNetworkError, CacheReadError, finalMediaURL, readCacheMedia, useCacheSource } from "./cache-source";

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
      if (req.url.endsWith("/missing")) return new Response(null, { status: 404 });
      if (req.url.endsWith("/blocked")) return new Response(null, { status: 403 });
      if (req.url.endsWith("/html")) return new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
      if (req.url.endsWith("/empty")) return new Response(null, { status: 204 });
      return Response.json({ error: "来源返回 HTTP 403，请检查来源后重试" }, { status: 502 });
    },
  });
  try {
    const read = (path: string) => readCacheMedia(new URL(path, server.url), false, signal(), () => {});
    for (const [path, status] of [["refused", "403"], ["blocked", "403"], ["missing", "404"]]) {
      const failure = await read(path).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(CacheReadError);
      expect(failure.message).toContain("HTTP " + status);
    }
    await expect(read("html")).rejects.toThrow("未返回可缓存");
    await expect(read("empty")).rejects.toThrow("未返回可缓存");
    expect(requests).toBe(5);
  } finally { await server.stop(true); }
});

test("times only active body reads and closes the stalled connection", async () => {
  let send!: ReadableStreamDefaultController<Uint8Array>;
  let disconnected!: () => void;
  const closed = new Promise<void>(resolve => { disconnected = resolve; });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, fetch() {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { send = controller; controller.enqueue(Uint8Array.of(1)); },
        cancel() { disconnected(); },
      }));
    },
  });
  try {
    const response = await readCacheMedia(server.url, false, signal(), () => {}, 80);
    expect(response.url).toBe(server.url.href);
    expect(finalMediaURL(response, new URL("/other", server.url)).href).toBe(server.url.href);
    const reader = response.body!.getReader();
    expect((await reader.read()).value).toEqual(Uint8Array.of(1));
    // Simulate a storage write that lasts longer than the read deadline.
    await Bun.sleep(120);
    send.enqueue(Uint8Array.of(2));
    expect((await reader.read()).value).toEqual(Uint8Array.of(2));
    await expect(reader.read()).rejects.toBeInstanceOf(CacheNetworkError);
    await closed;
  } finally { await server.stop(true); }
});

test("user cancellation during a body read preserves the abort reason", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, fetch() {
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(Uint8Array.of(1)); } }));
    },
  });
  try {
    const abort = new AbortController();
    const response = await readCacheMedia(server.url, false, abort.signal, () => {});
    const reader = response.body!.getReader();
    await reader.read();
    const next = reader.read();
    abort.abort(new Error("cancelled"));
    await expect(next).rejects.toBe(abort.signal.reason);
  } finally { await server.stop(true); }
});
