import { afterEach, expect, test } from "bun:test";
import { createCastBridge, type CastPeer } from "./cast-bridge";

const servers: Bun.Server<CastPeer>[] = [];
const block = 256 * 1024;
afterEach(async () => { await Promise.all(servers.splice(0).map(server => server.stop(true))); });

// The client project includes DOM typings, which omit Bun's custom header overload.
const BunSocket = WebSocket as typeof WebSocket & (new (url: string, options: Bun.WebSocketOptions) => WebSocket);
type Packet = { token: string } | { pull: number } | { cancel: number }
  | { request: number; name: string; method: string; range: string | null };

// Exercise Bun's real upgrade, response streaming, request cancellation and
// HEAD handling with a loopback-only client and generated, non-media bytes.
async function session(options?: Parameters<typeof createCastBridge>[0]) {
  const bridge = createCastBridge(options);
  const server = Bun.serve<CastPeer>({
    port: 0, hostname: "127.0.0.1",
    websocket: bridge.websocket,
    fetch(request, server) { return bridge.handle(request, server, "https://" + server.url.host); },
  });
  servers.push(server);
  const page = "https://" + server.url.host;
  const root = server.url.href + "__kanah_cast/";
  const endpoint = root.replace(/^http:/, "ws:") + "connect";
  const ws = new BunSocket(endpoint, { headers: { Origin: page } });
  const queue: Packet[] = [];
  const waiters: ((message: Packet) => void)[] = [];
  const next = () => new Promise<Packet>(resolve => {
    if (queue.length) resolve(queue.shift()!);
    else waiters.push(resolve);
  });
  ws.onmessage = event => {
    const packet = JSON.parse(event.data);
    if (waiters.length) waiters.shift()!(packet);
    else queue.push(packet);
  };
  const closed = new Promise<void>(resolve => { ws.onclose = () => resolve(); });
  async function nextRequest() {
    const packet = await next();
    if (!("request" in packet)) throw new Error("Expected a media request");
    return packet;
  }
  const hello = await next();
  if (!("token" in hello)) throw new Error("Expected session initialization");
  const { token } = hello;
  expect(token).toMatch(/^[a-f0-9-]{36}$/);
  const path = root + token + "/";
  const get = (name: string, init?: RequestInit) => fetch(path + name, init);
  const meta = (request: number, status: number, size: number, contentRange?: string) =>
    ws.send(JSON.stringify({ request, status, size, contentRange }));
  const chunk = (request: number, bytes: Uint8Array) => {
    const packet = new Uint8Array(4 + bytes.length);
    new DataView(packet.buffer).setUint32(0, request);
    packet.set(bytes, 4);
    ws.send(packet);
  };
  return { ws, closed, endpoint, get, path, next, nextRequest, meta, chunk };
}

test("HEAD followed by range probes preserves sizes, fixed types and response isolation", async () => {
  const { get, next, nextRequest, meta, chunk } = await session();
  const head = get("media.mp4", { method: "HEAD" });
  const first = await nextRequest();
  expect(first).toEqual({ request: 1, name: "media.mp4", method: "HEAD", range: null });
  meta(first.request, 200, 100);
  const info = await head;
  expect(info.headers.get("content-length")).toBe("100");
  expect(info.headers.get("content-type")).toBe("video/mp4");
  expect((await info.bytes()).length).toBe(0);
  expect(await next()).toEqual({ cancel: first.request });
  for (const [range, contentRange] of [["bytes=0-1", "bytes 0-1/100"], ["bytes=-2", "bytes 98-99/100"],
    ["bytes=98-", "bytes 98-99/100"], ["bytes=98-150", "bytes 98-99/100"]]) {
    const pending = get("media.mp4", { headers: { range } });
    const { request } = await nextRequest();
    meta(request, 206, 2, contentRange);
    expect(await next()).toEqual({ pull: request });
    chunk(request, Uint8Array.of(42, 37));
    const response = await pending;
    expect(response.status).toBe(206);
    expect(response.headers.get("content-length")).toBe("2");
    expect(response.headers.get("content-range")).toBe(contentRange);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    expect(await response.bytes()).toEqual(Uint8Array.of(42, 37));
    expect(await next()).toEqual({ cancel: request });
  }
  const invalid = get("media.webm", { headers: { range: "bytes=100-" } });
  meta((await nextRequest()).request, 416, 0, "bytes */100");
  const rejected = await invalid;
  expect(rejected.status).toBe(416);
  expect(rejected.headers.get("content-range")).toBe("bytes */100");
});

test("streams multiple windows in order while a second request completes independently", async () => {
  const { get, next, nextRequest, meta, chunk } = await session();
  const large = get("part-100.ts");
  const id = (await nextRequest()).request;
  meta(id, 200, 9 * block + 2);
  for (let i = 0; i < 4; i++) expect(await next()).toEqual({ pull: id });
  const list = get("list-1.m3u8");
  const second = await nextRequest();
  expect(second.name).toBe("list-1.m3u8");
  const manifest = "#EXTM3U\n#EXTINF:1,\npart-100.ts\n#EXT-X-ENDLIST\n";
  meta(second.request, 200, manifest.length);
  expect(await next()).toEqual({ pull: second.request });
  chunk(second.request, new TextEncoder().encode(manifest));
  const response = await list;
  expect(response.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
  expect(await response.text()).toBe(manifest);
  expect(await next()).toEqual({ cancel: second.request });

  const body = large.then(async result => {
    expect(result.headers.get("content-type")).toBe("video/mp2t");
    return result.bytes();
  });
  for (let i = 0; i < 10; i++) {
    if (i >= 4) expect(await next()).toEqual({ pull: id });
    chunk(id, new Uint8Array(i === 9 ? 2 : block).fill(i));
  }
  expect(await next()).toEqual({ cancel: id });
  const bytes = await body;
  expect(bytes.length).toBe(9 * block + 2);
  for (let i = 0; i < 10; i++) expect(bytes[i * block]).toBe(i);
});

test("rejects non-page upgrades, token mismatches, navigation and non-media targets before contacting the page", async () => {
  const { endpoint, get, path, nextRequest, meta } = await session();
  const foreign = new BunSocket(endpoint, { headers: { Origin: "https://other.example.test" } });
  expect(await new Promise<boolean>(resolve => {
    foreign.onopen = () => resolve(true);
    foreign.onerror = foreign.onclose = () => resolve(false);
  })).toBe(false);
  expect((await fetch(path.replace(/[a-f0-9-]{36}/, crypto.randomUUID()) + "media.mp4")).status).toBe(404);
  for (const name of ["index.m3u8?x=1", "part-1.html", "part-1.m3u8", "bytes-1", "complete.json", "media.js",
    "%2fmedia.mp4", "other/part-4.ts", "https://example.test/media.mp4"]) expect((await get(name)).status).toBe(404);
  expect((await get("media.mp4", { method: "POST" })).status).toBe(405);
  for (const [key, value] of [["sec-fetch-dest", "script"], ["sec-fetch-mode", "navigate"],
    ["Origin", "https://other.example.test"], ["accept", "text/html"]]) {
    expect((await get("index.m3u8", { headers: { [key]: value } })).status).toBe(403);
  }
  for (const range of ["bytes=0-1,4-9", "bytes=-", "other=1-2"]) {
    expect((await get("media.mp4", { headers: { range } })).status).toBe(416);
  }
  const key = get("part-1.bin");
  const packet = await nextRequest();
  expect(packet.name).toBe("part-1.bin");
  meta(packet.request, 404, 0);
  expect((await key).status).toBe(404);
});

test("rejects inconsistent metadata and excess bytes, ignores cancelled frames, revokes URL on disconnect", async () => {
  const { ws, closed, get, next, nextRequest, meta, chunk } = await session();
  const wrong = get("media.mp4", { headers: { range: "bytes=2-3" } });
  const { request } = await nextRequest();
  meta(request, 206, 2, "bytes 3-4/5");
  expect((await wrong).status).toBe(502);
  expect(await next()).toEqual({ cancel: request });
  const oversized = get("media.webm");
  const second = (await nextRequest()).request;
  meta(second, 200, 1);
  expect(await next()).toEqual({ pull: second });
  chunk(second, Uint8Array.of(1, 2));
  expect((await oversized).status).toBe(502);
  expect(await next()).toEqual({ cancel: second });
  const abort = new AbortController();
  const stopped = get("media.mp4", { signal: abort.signal }).catch(() => null);
  const third = (await nextRequest()).request;
  abort.abort();
  expect(await stopped).toBeNull();
  expect(await next()).toEqual({ cancel: third });
  chunk(third, Uint8Array.of(7));
  const pending = get("media.mp4");
  await next();
  ws.close();
  await closed;
  expect((await pending).status).toBe(502);
  expect((await get("media.mp4")).status).toBe(404);
});

test("limits concurrent reads, times out a silent sender and expires an idle session", async () => {
  const { get, next, closed } = await session({ timeoutMs: 120, idleMs: 100 });
  const pending = Array.from({ length: 8 }, () => get("index.m3u8"));
  for (let i = 0; i < 8; i++) await next();
  expect((await get("index.m3u8")).status).toBe(429);
  expect((await Promise.all(pending)).map(result => result.status)).toEqual(Array(8).fill(504));
  await closed;
  expect((await get("index.m3u8")).status).toBe(404);
});

test("cancelling a streaming GET releases its slot without closing the session", async () => {
  const { get, next, nextRequest, meta, chunk } = await session();
  const stop = new AbortController();
  const pending = get("media.mp4", { signal: stop.signal });
  const { request } = await nextRequest();
  meta(request, 200, 12 * block);
  for (let i = 0; i < 4; i++) expect(await next()).toEqual({ pull: request });
  chunk(request, new Uint8Array(block));
  const response = await pending;
  expect(response.status).toBe(200);
  await response.body!.cancel();
  stop.abort();
  const packet = await next();
  expect("pull" in packet ? await next() : packet).toEqual({ cancel: request });
  chunk(request, Uint8Array.of(1)); // Already in flight at cancellation.
  const retry = get("media.mp4", { method: "HEAD" });
  const second = await nextRequest();
  meta(second.request, 200, 12 * block);
  expect((await retry).status).toBe(200);
});
