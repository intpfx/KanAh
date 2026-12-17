import { cachePrefix, hasCacheWorker } from "./browser-cache";
import type { SavedMedia } from "./library";

const frameSize = 256 * 1024;
const failed = "缓存投屏连接中断，请保持页面打开并重试。";

interface Transfer {
  controller: AbortController;
  stream?: ReadableStreamDefaultReader<Uint8Array>;
  buffer?: Uint8Array;
  queue: Promise<void>;
  remaining: number;
}

// A receiver cannot use the sender's service worker. Only answer requests for
// the selected entry, never a URL or an arbitrary path supplied by the peer.
export function connectCachedVideo(entry: SavedMedia, signal: AbortSignal, onClose: () => void) {
  return new Promise<string>((resolve, reject) => {
    const base = cachePrefix + entry.id + "/";
    if (!entry.browser || !entry.path?.startsWith(base) || !hasCacheWorker() ||
      !/^(index\.m3u8|media\.(?:mp4|webm|ogv))$/.test(entry.path.slice(base.length))) {
      throw new Error("此缓存格式不支持投屏。");
    }
    const root = entry.path.slice(base.length);
    const socket = new WebSocket(new URL("/__kanah_cast/connect", location.href.replace(/^http/, "ws")));
    const transfers = new Map<number, Transfer>();
    let token = "";
    const deadline = setTimeout(() => socket.close(), 15000);

    const cancel = (request: number) => {
      const job = transfers.get(request);
      transfers.delete(request);
      job?.controller.abort();
      void job?.stream?.cancel().catch(() => {});
    };
    const close = () => socket.close();
    signal.addEventListener("abort", close, { once: true });
    socket.onclose = () => {
      clearTimeout(deadline);
      signal.removeEventListener("abort", close);
      for (const request of transfers.keys()) cancel(request);
      if (token) navigator.serviceWorker.controller?.postMessage({ type: "kanah-cast", token, id: null });
      if (!token) reject(new Error(failed));
      else if (!signal.aborted) onClose();
    };

    async function respond(request: number, name: string, method: string, range: string | null) {
      if (transfers.size >= 8 || transfers.has(request) || !["GET", "HEAD"].includes(method) ||
          !(name === root || (entry.hls && /^(?:list-\d+\.m3u8|part-\d+\.[a-z0-9]{1,5})$/.test(name)))) {
        socket.send(JSON.stringify({ request, status: 404, size: 0 }));
        return;
      }
      const job: Transfer = { controller: new AbortController(), remaining: 0, queue: Promise.resolve() };
      transfers.set(request, job);
      const response = await fetch(base + name, {
        signal: job.controller.signal, redirect: "error", mode: "same-origin", method,
        headers: range ? { Range: range } : {},
      });
      if (!transfers.has(request)) return;
      const size = response.ok ? Number(response.headers.get("Content-Length")) : 0;
      const contentRange = response.headers.get("Content-Range") ?? undefined;
      if (method === "GET" && response.ok && response.body) {
        job.remaining = size;
        job.stream = response.body.getReader();
      }
      socket.send(JSON.stringify({ request, size, contentRange, status: response.status }));
    }

    async function pull(request: number, job: Transfer) {
      if (!job.stream || !job.remaining || job.controller.signal.aborted) return;
      const length = Math.min(frameSize, job.remaining);
      const packet = new Uint8Array(length + 4);
      new DataView(packet.buffer).setUint32(0, request);
      for (let offset = 4; offset < packet.length;) {
        if (!job.buffer?.length) {
          const data = await job.stream.read();
          if (data.done) throw new Error(failed);
          job.buffer = data.value;
        }
        const count = Math.min(job.buffer.length, packet.length - offset);
        packet.set(job.buffer.subarray(0, count), offset);
        offset += count;
        job.buffer = job.buffer.subarray(count);
      }
      if (job.controller.signal.aborted) return;
      socket.send(packet);
      job.remaining -= length;
    }

    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (!token && /^[a-f0-9-]{36}$/.test(message.token)) {
        token = message.token;
        clearTimeout(deadline);
        // Native HLS stacks may bypass the worker for segments. Keep their
        // manifest and its relative resources on the same HTTP transport.
        if (!entry.hls) navigator.serviceWorker.controller?.postMessage({ type: "kanah-cast", token, id: entry.id });
        resolve("/__kanah_cast/" + token + "/" + root);
      } else if (Number.isInteger(message.cancel)) {
        cancel(message.cancel);
      } else if (Number.isInteger(message.pull)) {
        const id = message.pull;
        const job = transfers.get(id);
        if (job) job.queue = job.queue.then(() => pull(id, job)).catch(() => {
          if (transfers.has(id)) close();
        });
      } else if (token && Number.isInteger(message.request)) {
        const { request, name, method, range } = message;
        void respond(request, name, method, range).catch(() => {
          if (transfers.has(request)) socket.send(JSON.stringify({ request, status: 500, size: 0 }));
        });
      } else close();
    };
    if (signal.aborted) close();
  });
}
