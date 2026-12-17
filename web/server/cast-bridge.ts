// Only the page holding the active cache can answer a media request. This server
// never opens a file, resolves a source URL or keeps a copy after the transfer.
const root = "/__kanah_cast/";
const media = /^\/__kanah_cast\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/((?:index|list-\d{1,2})\.m3u8|part-\d{1,5}\.[a-z0-9]{1,5}|media\.(?:mp4|webm|ogv))$/;
const types: Record<string, string> = {
  aac: "audio/aac", ac3: "audio/ac3", bin: "application/octet-stream", ec3: "audio/eac3", flac: "audio/flac",
  m4a: "audio/mp4", m4s: "video/iso.segment", m3u8: "application/vnd.apple.mpegurl", mp3: "audio/mpeg",
  mp4: "video/mp4", ogg: "audio/ogg", ogv: "video/ogg", opus: "audio/ogg", ts: "video/mp2t",
  ttml: "application/ttml+xml", vtt: "text/vtt", wav: "audio/wav", webm: "video/webm",
};
const headers = {
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const maxPeers = 12;
const perPeer = 8;
const maxTransfers = 32;
const chunkSize = 256 * 1024;
const windowSize = 4;
const singleRange = /^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/i;

interface Metadata {
  request: number;
  status: number;
  size: number;
  contentRange?: string;
}

interface Transfer {
  metadata: (meta: Metadata) => void;
  chunk: (bytes: Uint8Array) => void;
  fail: (status: number) => void;
}

export interface CastPeer {
  token: string;
  next: number;
  transfers: Map<number, Transfer>;
  idle?: ReturnType<typeof setTimeout>;
}

type Socket = Bun.ServerWebSocket<CastPeer>;

function empty(status: number) {
  return new Response(null, { status, headers });
}

function validMeta({ status, size, contentRange }: Metadata, range: string | null) {
  if (!Number.isSafeInteger(size) || size < 0) return false;
  if (status === 404 || status === 500) return size === 0 && !contentRange;
  if (!range) return status === 200 && size > 0 && !contentRange;
  if (typeof contentRange !== "string") return false;
  const offsets = /^bytes (?:(\d{1,16})-(\d{1,16})|\*)\/(\d{1,16})$/.exec(contentRange);
  if (!offsets) return false;
  const total = Number(offsets[3]);
  if (!Number.isSafeInteger(total)) return false;
  const [first, last] = range.slice(6).split("-");
  const start = first ? Number(first) : Math.max(0, total - Number(last));
  const end = first && last ? Math.min(total - 1, Number(last)) : total - 1;
  if (start > end) return status === 416 && size === 0 && !offsets[1];
  return status === 206 && size === end - start + 1 && Number(offsets[1]) === start && Number(offsets[2]) === end;
}

export function createCastBridge({ idleMs = 300_000, timeoutMs = 30_000 } = {}) {
  const peers = new Map<string, Socket>();
  let active = 0;

  function revoke(ws: Socket) {
    const peer = ws.data;
    clearTimeout(peer.idle);
    peers.delete(peer.token);
    for (const transfer of peer.transfers.values()) transfer.fail(502);
  }

  function expireWhenIdle(ws: Socket) {
    const peer = ws.data;
    if (peer.transfers.size || !peers.has(peer.token)) return;
    peer.idle = setTimeout(() => {
      revoke(ws);
      ws.close(1000);
    }, idleMs);
  }

  const websocket: Bun.WebSocketHandler<CastPeer> = {
    maxPayloadLength: chunkSize + 4,
    backpressureLimit: 64 * 1024,
    closeOnBackpressureLimit: true,
    idleTimeout: 60,
    sendPings: true,
    open(ws) {
      if (peers.size >= maxPeers) return ws.close(1013);
      const { token } = ws.data;
      peers.set(token, ws);
      expireWhenIdle(ws);
      ws.send(JSON.stringify({ token }));
    },
    close: revoke,
    message(ws, data) {
      const { transfers } = ws.data;
      // A cancelled request may still have a few frames in flight.
      if (typeof data !== "string") {
        if (data.length <= 4 || data.length > chunkSize + 4) return ws.close(1002);
        transfers.get(data.readUInt32BE(0))?.chunk(data.subarray(4));
        return;
      }
      if (data.length > 512) return ws.close(1002);
      let meta: Metadata;
      try { meta = JSON.parse(data); } catch { return ws.close(1002); }
      if (!Number.isInteger(meta?.request)) return ws.close(1002);
      transfers.get(meta.request)?.metadata(meta);
    },
  };

  function forward(ws: Socket, http: Request, name: string, type: string, range: string | null) {
    const peer = ws.data;
    const request = ++peer.next;
    const { method, signal } = http;
    clearTimeout(peer.idle);
    active++;
    return new Promise<Response>(resolve => {
      let watchdog: ReturnType<typeof setTimeout>;
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let small: { bytes: Uint8Array<ArrayBuffer>; init: ResponseInit } | undefined;
      let remaining = 0;
      let outstanding = 0;

      function finish() {
        if (!peer.transfers.delete(request)) return;
        active--;
        clearTimeout(watchdog);
        signal.removeEventListener("abort", abort);
        if (peers.has(peer.token)) {
          ws.send(JSON.stringify({ cancel: request }));
          expireWhenIdle(ws);
        }
      }

      function fail(status: number) {
        finish();
        if (controller) controller.error(new DOMException("投屏传输中断", "AbortError"));
        else resolve(empty(status));
      }

      function abort() { fail(499); }

      function arm(delay = timeoutMs) {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => fail(504), delay);
      }

      // Count both queued chunks and pending WS replies against the same
      // window. The next credit is issued only when the HTTP side pulls.
      function pull() {
        if (!peer.transfers.has(request)) return;
        const capacity = small ? 1 : controller?.desiredSize ?? 0;
        const limit = Math.min(windowSize, capacity, Math.ceil(remaining / chunkSize));
        while (outstanding < limit) {
          outstanding++;
          arm();
          if (!ws.send(JSON.stringify({ pull: request }))) return fail(502);
        }
      }

      peer.transfers.set(request, {
        fail,
        metadata(meta) {
          if (controller || small || !validMeta(meta, range)) return fail(502);
          const { status, size, contentRange } = meta;
          const responseHeaders = new Headers(headers);
          responseHeaders.set("Content-Type", type);
          responseHeaders.set("Accept-Ranges", "bytes");
          responseHeaders.set("Content-Length", String(size));
          if (contentRange) responseHeaders.set("Content-Range", contentRange);
          remaining = size;
          arm();
          const init = { status, headers: responseHeaders };
          // Bun sends ReadableStreams chunked. Keep Content-Length on short
          // byte probes and small playlists without buffering whole videos.
          if (method === "GET" && size > 0 && size <= chunkSize) {
            small = { bytes: new Uint8Array(size), init };
            return pull();
          }
          const body = method === "HEAD" || !size ? null : new ReadableStream<Uint8Array>({
            start(stream) { controller = stream; },
            pull, cancel: finish,
          }, { highWaterMark: windowSize });
          if (!body) finish();
          resolve(new Response(body, init));
        },
        chunk(bytes) {
          if (!outstanding || bytes.length > remaining) return fail(502);
          outstanding--;
          if (small) {
            small.bytes.set(bytes, small.bytes.length - remaining);
            remaining -= bytes.length;
            if (remaining) return pull();
            resolve(new Response(small.bytes, small.init));
            return finish();
          }
          if (!controller) return fail(502);
          remaining -= bytes.length;
          // A full HTTP queue can mean the receiver is paused, not that
          // the sender has missed a requested frame.
          arm(outstanding ? timeoutMs : idleMs);
          controller.enqueue(bytes);
          if (!remaining) {
            controller.close();
            finish();
          }
        },
      });
      signal.addEventListener("abort", abort, { once: true });
      arm();
      if (signal.aborted) return abort();
      if (!ws.send(JSON.stringify({ request, name, method, range }))) fail(502);
    });
  }

  function handle(request: Request, server: Bun.Server<CastPeer>, origin: string) {
    const url = new URL(request.url);
    const get = (name: string) => request.headers.get(name);
    if (origin !== "https://" + get("Host") || request.url.includes("?") || url.hash) return empty(404);
    if (url.pathname === root + "connect") {
      if (get("Origin") !== origin || ![null, "same-origin"].includes(get("Sec-Fetch-Site"))) return empty(403);
      if (request.method !== "GET" || get("Upgrade")?.toLowerCase() !== "websocket") return empty(400);
      if (peers.size >= maxPeers) return empty(503);
      const data: CastPeer = { token: crypto.randomUUID(), next: 0, transfers: new Map() };
      return server.upgrade(request, { data }) ? undefined : empty(400);
    }
    if (request.method !== "GET" && request.method !== "HEAD") return empty(405);
    if (![null, origin].includes(get("Origin")) || ![null, "same-origin", "none"].includes(get("Sec-Fetch-Site")) ||
        ![null, "empty", "video", "audio", "track"].includes(get("Sec-Fetch-Dest")) ||
        get("Sec-Fetch-Mode") === "navigate" || get("Upgrade") || get("Service-Worker") ||
        /text\/html|application\/xhtml|(?:java|ecma)script/i.test(get("Accept") ?? "")) return empty(403);
    const match = media.exec(url.pathname);
    if (!match) return empty(404);
    const [, token, name] = match;
    const ws = peers.get(token);
    const ext = name.slice(name.lastIndexOf(".") + 1);
    if (!ws || !Object.hasOwn(types, ext) || name.startsWith("part-") && ext === "m3u8") return empty(404);
    const range = get("Range");
    if (range !== null && !singleRange.test(range)) return empty(416);
    if (ws.data.transfers.size >= perPeer || active >= maxTransfers) return empty(429);
    server.timeout(request, 0);
    return forward(ws, request, name, types[ext], range);
  }

  return { websocket, handle };
}
