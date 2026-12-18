import type { Stream } from "./content";
import { readCacheResponse, retryStatus, withCacheBody } from "../shared/cache-response";

// Only the browser makes direct requests. A playlist must never turn a LAN
// address into a new server-side media session or receive a source's headers.
export function directMediaURL(value: string, base?: URL): URL | undefined {
  if (!value?.trim() || value.length > 8192) return;
  let url: URL;
  try { url = new URL(value, base); } catch { return; }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.href.length > 8192) return;
  const host = url.hostname.replace(/\.$/, "");
  if (!host.includes(".") || /(?:^|\.)(?:local|localhost|internal)$/.test(host) ||
      /^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(host)) return;
  return url;
}

export class CacheReadError extends Error {}
export class CacheNetworkError extends CacheReadError {}

export async function useCacheSource<T>(
  stream: Stream, relayPath: () => Promise<string>, signal: AbortSignal,
  attempt: (root: URL, direct: boolean) => Promise<T>, retry: () => void, resumeRelay = false,
): Promise<T> {
  signal.throwIfAborted();
  const direct = !resumeRelay && !Object.keys(stream.headers ?? {}).length && directMediaURL(stream.url);
  if (direct) {
    try {
      return await attempt(direct, true);
    } catch (error) {
      signal.throwIfAborted();
      // A blocked CORS request may still work through the usual relay. A
      // storage/format error or an aborted transfer must not restart the job.
      if (!(error instanceof CacheReadError)) throw error;
      retry();
    }
  }
  const path = await relayPath();
  signal.throwIfAborted();
  if (!/^\/api\/media\/[a-zA-Z0-9_-]{1,128}\/[a-zA-Z0-9_-]{1,128}(?:\.[a-zA-Z0-9]{1,6})?$/.test(path)) {
    throw new Error("缓存地址无效，请刷新后重试。");
  }
  return attempt(new URL(path, location.origin), false);
}

export function finalMediaURL(response: Response, requested: URL) {
  return response.url ? new URL(response.url) : requested;
}

// Time only an outstanding network read. Storage backpressure or a large file
// should not use up a deadline while the application is not asking for data.
function guardBody(response: Response, signal: AbortSignal, timeout: AbortController, idleMs: number) {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach: () => void;
  let closed = false;
  function finish() {
    closed = true;
    clearTimeout(timer);
    detach();
    reader.releaseLock();
  }
  function cancel(reason: unknown) {
    const pending = reader.cancel(reason).catch(() => {});
    finish();
    return pending;
  }
  return withCacheBody(response, new ReadableStream<Uint8Array>({
    start(controller) {
      const abort = () => {
        void cancel(signal.reason);
        controller.error(signal.reason);
      };
      detach = () => signal.removeEventListener("abort", abort);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    },
    async pull(controller) {
      timer = setTimeout(() => timeout.abort(new CacheNetworkError("媒体读取超时，请重试。")), idleMs);
      try {
        const { value, done } = await reader.read();
        if (closed) return;
        if (done) {
          finish();
          controller.close();
        } else controller.enqueue(value);
      } catch {
        if (closed) return;
        finish();
        throw new CacheNetworkError("媒体传输中断，请重试。");
      } finally { clearTimeout(timer); }
    },
    cancel,
  }, { highWaterMark: 0 }));
}

export async function readCacheMedia(target: URL, direct: boolean, signal: AbortSignal, retry: () => void, idleMs = 30_000) {
  let response: Response;
  try {
    response = await readCacheResponse(async (headers, active) => {
      const timeout = new AbortController();
      const combined = AbortSignal.any([active, timeout.signal]);
      const timer = setTimeout(() => timeout.abort(new DOMException("连接超时", "TimeoutError")), 25_000);
      try {
        const result = await fetch(target, {
          signal: combined, headers, cache: "no-store",
          credentials: direct ? "omit" : "same-origin", mode: direct ? "cors" : "same-origin",
          redirect: direct ? "follow" : "error",
        });
        if (direct && result.url && !directMediaURL(result.url)) {
          void result.body?.cancel().catch(() => {});
          throw new CacheReadError("媒体跳转到了不支持的地址。");
        }
        return guardBody(result, combined, timeout, idleMs);
      } finally { clearTimeout(timer); }
    }, signal, retry);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TypeError || error instanceof DOMException) {
      throw new CacheNetworkError(error.name === "TimeoutError" ? "媒体连接超时，请重试。" : "无法连接媒体，请检查网络后重试。");
    }
    if (direct && error instanceof Error) throw new CacheReadError(error.message);
    throw error;
  }
  const type = response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (response.status !== 200 || !response.body || type === "text/html" || type === "application/json") {
    const temporary = retryStatus(response);
    const canRetry = temporary && temporary !== 429 && !response.headers.has("Retry-After");
    if (!direct && !response.ok && type === "application/json") {
      const message = (await response.json().catch(() => null))?.error;
      signal.throwIfAborted();
      if (typeof message === "string" && message.length <= 160 && !message.includes("://")) {
        throw canRetry ? new CacheNetworkError(message) : new Error(message);
      }
    }
    void response.body?.cancel().catch(() => {});
    if ([401, 403, 429].includes(response.status)) {
      throw new Error("来源拒绝了缓存请求（HTTP " + response.status + "），请稍后重试或切换线路。");
    }
    if (response.ok) throw new CacheReadError("来源未返回可缓存的媒体。");
    const message = "媒体请求失败（HTTP " + response.status + "），请重试或切换线路。";
    throw canRetry ? new CacheNetworkError(message) : new Error(message);
  }
  return response;
}
