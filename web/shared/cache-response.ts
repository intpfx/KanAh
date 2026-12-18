const incomplete = "来源返回的媒体范围或长度不完整，请重试或切换线路。";
const maxRanges = 32_768;
export const retryHeader = "X-Kanah-Retry-Status";
export const transientStatuses = new Set([429, 500, 502, 503, 504]);

// The relay retains its public 502 JSON shape for upstream errors. Only an
// explicit hint from the relay makes such a response eligible for retry.
export function retryStatus(response: Response) {
  const json = /^application\/json(?:\s*;|$)/i.test(response.headers.get("Content-Type") ?? "");
  const status = response.status === 502 && json
    ? Number(response.headers.get(retryHeader)) : response.status;
  return transientStatuses.has(status) ? status : undefined;
}

export function retryAfterMs(value: string) {
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  if (Number.isFinite(date) && new Date(date).toUTCString() === value) return Math.max(0, date - Date.now());
  return Infinity;
}

// Fetch metadata drives the manifest base URL and the handling of compressed
// CORS responses. A new Response with a replacement body otherwise loses it.
export function withCacheBody(source: Response, body: ReadableStream<Uint8Array>, init: ResponseInit = source) {
  return Object.defineProperties(new Response(body, init), {
    url: { value: source.url }, redirected: { value: source.redirected }, type: { value: source.type },
  });
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

function version(headers: Headers) {
  const tag = headers.get("ETag");
  if (tag !== null) return /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag) ? tag : undefined;
  const modified = headers.get("Last-Modified");
  if (modified && Number.isFinite(Date.parse(modified)) && new Date(modified).toUTCString() === modified) return modified;
}

function inspect(response: Response, offset: number, previous?: { total: number; validator?: string }) {
  function reject(message = incomplete): never {
    void response.body?.cancel().catch(() => {});
    throw new Error(message);
  }
  if (previous && response.status !== 206) reject("媒体续传失败，来源返回 HTTP " + response.status + "。");
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get("Content-Range") ?? "");
  const encoding = response.headers.get("Content-Encoding");
  if (!match || !response.body || (encoding && encoding.toLowerCase() !== "identity")) return reject();
  const start = Number(match[1]);
  const end = Number(match[2]) + 1;
  const total = Number(match[3]);
  const length = response.headers.get("Content-Length");
  if (!Number.isSafeInteger(total) || start !== offset || end <= start || end > total ||
      (length !== null && (!/^\d+$/.test(length) || Number(length) !== end - start)) ||
      (response.status === 200 && end !== total)) reject();
  const validator = version(response.headers);
  if (previous && (total !== previous.total || validator !== previous.validator)) {
    reject("下载期间媒体版本发生变化，请重新缓存。");
  }
  if (end < total && !validator) reject("来源缺少续传所需的版本信息，请切换线路。");
  return { total, end, validator, reader: response.body.getReader() };
}

// Only use this for repeatable reads, never for creating sessions or mutating data.
export async function retryRead(request: () => Promise<Response>, active: AbortSignal, onRetry?: () => void) {
  for (let attempt = 0; ; attempt++) {
    active.throwIfAborted();
    let delay = 200 * 2 ** attempt;
    try {
      const response = await request();
      if (active.aborted) void response.body?.cancel().catch(() => {});
      active.throwIfAborted();
      const status = retryStatus(response);
      const after = response.headers.get("Retry-After");
      if (attempt === 2 || !status || (status === 429 && after === null)) return response;
      if (after !== null) delay = Math.max(delay, retryAfterMs(after));
      // Never shorten a server-specified hold or wait indefinitely in a worker.
      if (delay > 10_000) return response;
      void response.body?.cancel().catch(() => {});
    } catch (error) {
      active.throwIfAborted();
      if (attempt === 2 || !(error instanceof TypeError ||
          error instanceof DOMException && ["NetworkError", "TimeoutError"].includes(error.name))) throw error;
    }
    onRetry?.();
    await pause(delay, active);
  }
}

// The caller owns the URL policy and passes the same signal to fetch. Retry only
// before handing bytes to the consumer, so a retry can never duplicate a write.
export async function readCacheResponse(
  request: (headers: Headers, active: AbortSignal) => Promise<Response>, signal: AbortSignal, onRetry?: () => void,
): Promise<Response> {
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  const load = (headers: Headers) => retryRead(() => request(headers, active), active, onRetry);

  const first = await load(new Headers());
  if (first.status !== 206 && (first.status !== 200 || !first.headers.has("Content-Range"))) return first;
  let part = inspect(first, 0);
  const headers = new Headers(first.headers);
  headers.delete("Content-Range");
  headers.delete("Content-Encoding");
  headers.delete("Transfer-Encoding");
  headers.set("Content-Length", String(part.total));

  let offset = 0;
  let count = 1;
  function cancel() { void part.reader.cancel(active.reason).catch(() => {}); }
  const body = new ReadableStream<Uint8Array>({
    start() { active.addEventListener("abort", cancel, { once: true }); },
    async pull(controller) {
      try {
        for (;;) {
          active.throwIfAborted();
          const { done, value } = await part.reader.read();
          active.throwIfAborted();
          if (!done) {
            offset += value.byteLength;
            if (offset > part.end) throw new Error(incomplete);
            controller.enqueue(value);
            return;
          }
          part.reader.releaseLock();
          if (offset !== part.end) throw new Error(incomplete);
          if (offset === part.total) {
            active.removeEventListener("abort", cancel);
            controller.close();
            return;
          }
          if (++count > maxRanges) throw new Error("来源返回的分段过多，请切换线路。");
          const next = await load(new Headers({ Range: "bytes=" + offset + "-", "If-Range": part.validator! }));
          part = inspect(next, offset, part);
        }
      } catch (error) {
        stop.abort(error);
        controller.error(error);
      }
    },
    cancel(reason) { stop.abort(reason); },
  }, { highWaterMark: 0 });
  return withCacheBody(first, body, { headers });
}
