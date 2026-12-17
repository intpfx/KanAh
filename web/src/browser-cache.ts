import { saveHls } from "./cache-hls";
import type { CacheInfo } from "./library";

export const cachePrefix = "/__kanah_cache/";
const namespace = "kanah-media-v1-";
const chunkSize = 2 * 1024 ** 2;
const quotaMessage = "浏览器空间不足，请在缓存管理中清理后重试。";

export function hasCacheWorker() {
  return navigator.serviceWorker?.controller?.scriptURL === location.origin + "/offline.js";
}

let preparing: Promise<void> | undefined;
export function prepareCacheWorker() {
  return preparing ??= installWorker().finally(() => { preparing = undefined; });
}

async function installWorker() {
  if (!window.isSecureContext || !navigator.serviceWorker || !window.caches) {
    throw new Error("此浏览器不支持离线缓存，请使用支持站点存储的浏览器。");
  }
  if (hasCacheWorker()) return;
  const registration = await navigator.serviceWorker.register("/offline.js", { scope: "/", updateViaCache: "none" });
  if (hasCacheWorker()) return;
  await new Promise<void>((resolve, reject) => {
    const worker = registration.installing ?? registration.waiting;
    const timer = setTimeout(() => finish(false), 120_000);
    function finish(ok: boolean) {
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener("controllerchange", check);
      worker?.removeEventListener("statechange", check);
      if (ok) resolve();
      else reject(new Error("离线组件暂不可用，请联网刷新后重试。"));
    }
    function check() {
      if (hasCacheWorker()) finish(true);
      else if (worker?.state === "redundant") finish(false);
    }
    navigator.serviceWorker.addEventListener("controllerchange", check);
    worker?.addEventListener("statechange", check);
    registration.active?.postMessage({ type: "kanah-claim" });
    check();
  });
}

function basePath(id: string) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error("缓存编号无效。");
  return cachePrefix + id + "/";
}

export async function browserCacheInfo(id: string) {
  const base = basePath(id);
  const read = (name: string) => caches.match(base + name, { cacheName: namespace + id });
  const marker = await read("complete.json");
  if (!marker) return;
  const info = await marker.json() as CacheInfo;
  if (info.id !== id || !info.path?.startsWith(base) || !Number.isSafeInteger(info.size) || info.size <= 0) return;
  const file = await read(info.path.slice(base.length));
  if (!file) return;
  await file.body?.cancel();
  return info;
}

export async function deleteBrowserCache(id: string) {
  basePath(id);
  await caches.delete(namespace + id);
}

// A native video may request any byte range. Keep direct files in independently readable blocks.
export async function writeBlocks(response: Response, write: (block: Uint8Array) => Promise<void>,
  signal: AbortSignal, blockSize = chunkSize) {
  const reader = response.body!.getReader();
  let block = new Uint8Array(blockSize);
  let used = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      for (let offset = 0; offset < value.length;) {
        signal.throwIfAborted();
        const length = Math.min(blockSize - used, value.length - offset);
        block.set(value.subarray(offset, offset + length), used);
        used += length;
        offset += length;
        if (used === blockSize) {
          await write(block);
          block = new Uint8Array(blockSize);
          used = 0;
        }
      }
    }
    if (used) await write(block.subarray(0, used));
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

function declared(response: Response) {
  const length = response.headers.get("Content-Length");
  return length && !response.headers.has("Content-Encoding") ? Number(length) : undefined;
}

function ensureComplete(response: Response, size: number) {
  const expected = declared(response);
  if (!size || (expected !== undefined && expected !== size)) throw new Error("文件不完整，请重新缓存。");
}

const extensions: Record<string, string> = {
  "video/mp4": "mp4", "application/mp4": "mp4", "video/webm": "webm", "video/ogg": "ogv",
  "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/wav": "wav",
  "audio/aac": "aac", "audio/flac": "flac", "audio/webm": "webm",
};

export async function saveInBrowser(id: string, path: string, signal: AbortSignal,
  progress: (written: number) => void): Promise<CacheInfo> {
  const base = basePath(id);
  if (!/^\/api\/media\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/.test(path) || !hasCacheWorker()) {
    throw new Error("缓存地址或离线组件无效，请刷新后重试。");
  }
  const storage = await navigator.storage?.estimate?.().catch(() => undefined);
  const available = storage?.quota ? storage.quota - (storage.usage ?? 0) : Infinity;
  const url = new URL(path, location.origin);
  const abort = new AbortController();
  const combined = AbortSignal.any([signal, abort.signal]);
  const read = (target: URL) => fetch(target, { signal: combined, redirect: "error", cache: "no-store", mode: "same-origin" });
  const store = await caches.open(namespace + id);
  let size = 0;
  let lastUpdate = 0;
  function reserve(bytes: number) {
    combined.throwIfAborted();
    if (size + bytes > available) throw new Error(quotaMessage);
    size += bytes;
    if (performance.now() - lastUpdate > 400) {
      lastUpdate = performance.now();
      progress(size);
    }
  }
  try {
    const first = await read(url);
    if (first.status !== 200 || !first.body || first.headers.has("Content-Range")) {
      throw new Error("无法完整读取媒体，请检查来源或切换线路。");
    }
    const type = first.headers.get("Content-Type")?.split(";")[0].toLowerCase() ?? "";
    const hls = /mpegurl/i.test(type) || path.endsWith(".m3u8");
    let name = "index.m3u8";
    if (hls) {
      await saveHls(url, first, read, async (file, response) => {
        let count = 0;
        const body = response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(bytes, controller) {
            reserve(bytes.length);
            count += bytes.length;
            controller.enqueue(bytes);
          },
        }));
        const mime = response.headers.get("Content-Type") ?? "application/octet-stream";
        const headers = new Headers({ "Content-Type": mime });
        if (declared(response)) headers.set("Content-Length", String(declared(response)));
        await store.put(base + file, new Response(body, { headers }));
        ensureComplete(response, count);
      });
    } else {
      const ext = extensions[type] ?? (type === "application/octet-stream" && path.match(/\.(mp4|webm|m4a|mp3|aac|flac|wav|ogg)$/)?.[1]);
      if (!ext) throw new Error("暂不支持缓存此格式。");
      if ((declared(first) ?? 0) > available) throw new Error(quotaMessage);
      name = "media." + ext;
      let index = 0;
      await writeBlocks(first, async block => {
        reserve(block.byteLength);
        await store.put(base + "bytes-" + index++, new Response(block as Uint8Array<ArrayBuffer>));
      }, combined);
      ensureComplete(first, size);
      await store.put(base + name, Response.json({ type, size, chunkSize }));
    }
    combined.throwIfAborted();
    const info = { id, size, hls, path: base + name };
    // Only the final marker makes the data readable by the worker or the next launch.
    await store.put(base + "complete.json", Response.json(info));
    const verified = await browserCacheInfo(id);
    combined.throwIfAborted();
    if (!verified || verified.size !== size) throw new Error("无法核对缓存，请重试。");
    return info;
  } catch (error) {
    abort.abort();
    await deleteBrowserCache(id);
    if (signal.aborted) throw new Error("已取消缓存。");
    if (error instanceof Error && error.name === "QuotaExceededError") throw new Error(quotaMessage);
    throw error;
  }
}
