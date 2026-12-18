import { saveHls } from "./cache-hls";
import { hlsCheckpoint, readCheckpoint, retainedProgress, type Checkpoint } from "./cache-checkpoint";
import { CacheReadError, finalMediaURL, readCacheMedia, useCacheSource } from "./cache-source";
import type { CacheProgress } from "./cache-progress";
import type { Stream } from "./content";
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

export async function browserCacheProgress(id: string) {
  const marker = await caches.match(basePath(id) + "partial.json", { cacheName: namespace + id });
  return retainedProgress(await readCheckpoint(marker));
}

// A native video may request any byte range. Keep direct files in independently readable blocks.
export async function writeBlocks(response: Response, write: (block: Uint8Array) => Promise<void>,
  signal: AbortSignal, blockSize = chunkSize, onRead?: (size: number) => void) {
  const reader = response.body!.getReader();
  let block = new Uint8Array(blockSize);
  let used = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      onRead?.(value.byteLength);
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
  const encoding = response.headers.get("Content-Encoding");
  if (!length || (encoding && encoding.toLowerCase() !== "identity")) return;
  const bytes = Number(length);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
}

function ensureComplete(response: Response, size: number) {
  const expected = declared(response);
  // CORS may expose the wire size but hide Content-Encoding after decoding.
  if (!size || (expected !== undefined && (size < expected || (size > expected && response.type !== "cors")))) {
    throw new CacheReadError("文件不完整，请重新缓存。");
  }
}

const extensions: Record<string, string> = {
  "video/mp4": "mp4", "application/mp4": "mp4", "video/webm": "webm", "video/ogg": "ogv",
  "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/wav": "wav",
  "audio/aac": "aac", "audio/flac": "flac", "audio/webm": "webm",
};

export async function saveInBrowser(id: string, stream: Stream, relayPath: () => Promise<string>,
  signal: AbortSignal, progress: (value: CacheProgress) => void): Promise<CacheInfo> {
  if (!hasCacheWorker()) throw new Error("离线组件未就绪，请刷新后重试。");
  const marker = await caches.match(basePath(id) + "partial.json", { cacheName: namespace + id });
  const previous = await readCheckpoint(marker);
  return useCacheSource(stream, relayPath, signal,
    (url, direct) => download(id, url, direct, !!stream.hls, signal, progress, previous),
    () => progress({ bytes: 0, phase: "retrying" }), previous?.direct === false);
}

async function download(id: string, url: URL, direct: boolean, isPlaylist: boolean, signal: AbortSignal,
  progress: (value: CacheProgress) => void, previous?: Checkpoint): Promise<CacheInfo> {
  const base = basePath(id);
  const storage = await navigator.storage?.estimate?.().catch(() => undefined);
  const available = storage?.quota ? storage.quota - (storage.usage ?? 0) : Infinity;
  const abort = new AbortController();
  const combined = AbortSignal.any([signal, abort.signal]);
  const read = (target: URL) => readCacheMedia(target, direct, combined, () => report("retrying"));
  const store = await caches.open(namespace + id);
  const checkpoint = hlsCheckpoint(store, base, direct, previous);
  let size = 0;
  let reusedBytes = 0;
  let lastUpdate = -Infinity;
  let totalBytes: number | undefined;
  let completedParts: number | undefined;
  let totalParts: number | undefined;
  function report(phase: CacheProgress["phase"] = "downloading", force = true) {
    combined.throwIfAborted();
    const now = performance.now();
    if (!force && now - lastUpdate < 200) return;
    lastUpdate = now;
    progress({ phase, bytes: size, totalBytes, completedParts, totalParts });
  }
  function reserve(bytes: number) {
    combined.throwIfAborted();
    if (size - reusedBytes + bytes > available) throw new Error(quotaMessage);
    size += bytes;
    if (!previous || totalParts !== undefined) report("downloading", false);
  }
  try {
    const first = await read(url);
    const type = first.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() ?? "";
    const path = finalMediaURL(first, url).pathname;
    const hls = isPlaylist || /mpegurl/i.test(type) || /\.m3u8$/i.test(path) || /\.m3u8$/i.test(url.pathname);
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
        if (response.type !== "cors" && declared(response)) headers.set("Content-Length", String(declared(response)));
        try {
          await store.put(base + file, new Response(body, { headers }));
          ensureComplete(response, count);
        } catch (error) {
          size -= count;
          await store.delete(base + file).catch(() => {});
          throw error;
        }
        if (file.startsWith("part-")) await checkpoint.saved(file, count);
      }, {
        direct,
        async resume(digest, names) {
          const retained = await checkpoint.resume(digest, names);
          reusedBytes = checkpoint.progress?.bytes ?? 0;
          size += reusedBytes;
          return retained;
        },
        onParts(done, total) {
          const initial = totalParts === undefined;
          completedParts = done;
          totalParts = total;
          report("downloading", initial || done === total || done === 1);
        },
        retryWrite(error) {
          if (combined.aborted || !(error instanceof TypeError || error instanceof CacheReadError)) return false;
          report("retrying");
          return true;
        },
      });
    } else {
      if (previous) throw new Error("此线路的媒体格式已变更，请删除旧任务后重新缓存。");
      const ext = extensions[type] ?? (!type || type === "application/octet-stream" ?
        path.toLowerCase().match(/\.(mp4|webm|m4a|mp3|aac|flac|wav|ogg)$/)?.[1] : undefined);
      if (!ext) throw new CacheReadError("暂不支持缓存此格式。");
      totalBytes = declared(first);
      if ((totalBytes ?? 0) > available) throw new Error(quotaMessage);
      report();
      name = "media." + ext;
      let index = 0;
      await writeBlocks(first, async block => {
        await store.put(base + "bytes-" + index++, new Response(block as Uint8Array<ArrayBuffer>));
      }, combined, chunkSize, reserve);
      ensureComplete(first, size);
      await store.put(base + name, Response.json({ type, size, chunkSize }));
    }
    report("verifying");
    const info = { id, size, hls, path: base + name };
    // Only the final marker makes the data readable by the worker or the next launch.
    await store.put(base + "complete.json", Response.json(info));
    const verified = await browserCacheInfo(id);
    combined.throwIfAborted();
    if (!verified || verified.size !== size) throw new Error("无法核对缓存，请重试。");
    await checkpoint.finish().catch(() => {});
    return info;
  } catch (error) {
    abort.abort();
    await checkpoint.flush().catch(() => {});
    const retain = !signal.aborted && (checkpoint.progress?.completedParts ?? 0) > 0;
    if (!retain) await deleteBrowserCache(id);
    else await store.delete(base + "complete.json");
    if (signal.aborted) throw new Error("已取消缓存。");
    if (error instanceof Error && error.name === "QuotaExceededError") throw new Error(quotaMessage);
    // A relay fallback after a mid-download error could discard an entire direct plan.
    if (retain && error instanceof CacheReadError) throw new Error(error.message);
    throw error;
  }
}
