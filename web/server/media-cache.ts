import { mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { readCacheResponse } from "../shared/cache-response";
import { decodedBody } from "./upstream";

type LoadMedia = (request: Request) => Promise<Response | undefined>;

interface CachedMedia {
  id: string;
  path: string;
  size: number;
  hls: boolean;
}

interface DownloadProgress {
  bytes: number;
  totalBytes?: number;
  completedParts?: number;
  totalParts?: number;
  phase: "preparing" | "downloading" | "verifying";
}

class CacheError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const MAX_BYTES = 2 * 1024 ** 3;
const MAX_PLAYLIST_BYTES = 2 * 1024 ** 2;
const MAX_PLAYLISTS = 24;
const MAX_RESOURCES = 20_000;
const MAX_DOWNLOADS = 2;
const PARALLEL_SEGMENTS = 5;
const CACHE_ROUTE = /^\/api\/cache\/([a-zA-Z0-9_-]{1,128})(?:\/((?:index|media|part-\d+|list-\d+)\.[a-z0-9]{1,6}))?$/;
const CACHE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const HLS_TYPE = "application/vnd.apple.mpegurl";
const MIME_TYPES = {
  aac: "audio/aac",
  ac3: "audio/ac3",
  bin: "application/octet-stream",
  ec3: "audio/eac3",
  flac: "audio/flac",
  m3u8: HLS_TYPE,
  m4a: "audio/mp4",
  m4s: "video/iso.segment",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  ogg: "audio/ogg",
  ogv: "video/ogg",
  opus: "audio/ogg",
  ts: "video/mp2t",
  ttml: "application/ttml+xml",
  vtt: "text/vtt",
  wav: "audio/wav",
  webm: "video/webm",
};

function mimeFor(name: string): string {
  const extension = extname(name).slice(1).toLowerCase();
  return Object.hasOwn(MIME_TYPES, extension)
    ? MIME_TYPES[extension as keyof typeof MIME_TYPES]
    : MIME_TYPES.bin;
}

function cacheJson(value: object, status = 200): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

function sourceUrl(value: string, base: URL): URL {
  const url = value.length <= 8192 ? URL.parse(value, base) : null;
  if (
    !url || url.origin !== base.origin || url.hash || url.username || url.password ||
    !/^\/api\/media\/.+/.test(url.pathname)
  ) {
    throw new CacheError("缓存地址无效，请重新选择资源。", 400);
  }
  return url;
}

async function loadMedia(load: LoadMedia, url: URL, signal: AbortSignal): Promise<Response> {
  signal.throwIfAborted();
  const response = await readCacheResponse(async headers => {
    const result = await load(new Request(url, { signal, headers }));
    if (!result) throw new CacheError("找不到缓存来源，请刷新播放地址。", 502);
    return result;
  }, signal);
  if (!response.body || response.status !== 200) {
    if (response.headers.get("Content-Type")?.startsWith("application/json")) {
      const message = (await response.json().catch(() => null))?.error;
      if (typeof message === "string" && message.length <= 160 && !message.includes("://")) {
        throw new CacheError(message, 502);
      }
    }
    await response.body?.cancel().catch(() => {});
    throw new CacheError("无法完整读取媒体，请刷新播放地址后重试。", 502);
  }
  return response;
}

function contentType(response: Response): string {
  return response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() ?? "";
}

function checkSize(size: number, limit: number) {
  if (size > limit) throw new CacheError("媒体超出缓存容量限制。", 413);
}

function decodedLength(response: Response) {
  const encoding = response.headers.get("Content-Encoding")?.trim().toLowerCase();
  if (encoding && encoding !== "identity") return;
  const length = response.headers.get("Content-Length");
  return length !== null && /^\d+$/.test(length) ? Number(length) : undefined;
}

async function readBody(
  response: Response,
  limit: number,
  consume: (chunk: Uint8Array) => void | Promise<void>,
) {
  const declaredSize = decodedLength(response);
  const reader = decodedBody(response)!.getReader();
  let size = 0;
  try {
    if (declaredSize !== undefined) checkSize(declaredSize, limit);
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      checkSize(size, limit);
      await consume(value);
    }
    if (declaredSize !== undefined && declaredSize !== size) {
      throw new CacheError("来源未返回完整媒体，请重试。", 502);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (!size) throw new CacheError("来源返回了空媒体。", 502);
}

function createBudget(progress: DownloadProgress) {
  let size = 0;
  return {
    progress,
    get size() { return size; },
    add(bytes: number) {
      checkSize(size + bytes, MAX_BYTES);
      size += bytes;
    },
  };
}

type Budget = ReturnType<typeof createBudget>;

async function writeMedia(response: Response, path: string, budget: Budget) {
  const writer = await open(path, "wx", 0o600).catch(async (error: unknown) => {
    await response.body?.cancel().catch(() => {});
    throw error;
  });
  try {
    await readBody(response, MAX_BYTES - budget.size, async (chunk) => {
      // Reserve space before concurrent writes, but report only successful writes.
      budget.add(chunk.byteLength);
      await writer.writeFile(chunk);
      budget.progress.bytes += chunk.byteLength;
    });
  } finally {
    await writer.close();
  }
}

const HLS_ATTRIBUTES = /(^|,)\s*([A-Z0-9-]+)\s*=\s*("[^"]*"|[^,]*)/g;

function hlsAttributes(line: string): Map<string, string> {
  return new Map([...line.slice(line.indexOf(":") + 1).matchAll(HLS_ATTRIBUTES)].map((match) => [
    match[2], match[3].trim().replace(/^"|"$/g, ""),
  ]));
}

function replaceUri(line: string, localName: (uri: string) => string): string {
  const offset = line.indexOf(":") + 1;
  if (offset === 0) return line;
  return line.slice(0, offset) + line.slice(offset).replace(HLS_ATTRIBUTES, (attribute, delimiter, key, value) => (
    key === "URI" ? `${delimiter}URI="${localName(value.trim().replace(/^"|"$/g, ""))}"` : attribute
  ));
}

function isManifest(url: URL, response: Response): boolean {
  return /\.m3u8?$/i.test(url.pathname) || /(?:vnd\.apple\.)?(?:x-)?mpegurl/.test(contentType(response));
}

async function readPlaylist(response: Response): Promise<string[]> {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  await readBody(response, MAX_PLAYLIST_BYTES, (chunk) => { parts.push(decoder.decode(chunk, { stream: true })); });
  parts.push(decoder.decode());
  const lines = parts.join("").trim().split(/\r?\n/).map((line) => line.trim());
  if (lines[0] !== "#EXTM3U") throw new CacheError("来源返回的 HLS 清单无效。", 502);
  if (lines.some((line) => /^#EXT-X-(?:DEFINE|SKIP):/.test(line))) {
    throw new CacheError("这条 HLS 线路的清单格式无法离线保存。", 422);
  }
  return lines;
}

function selectVariant(lines: string[]) {
  const variants = lines.flatMap((line, index) => {
    const uri = lines[index + 1];
    if (!line.startsWith("#EXT-X-STREAM-INF:") || !uri || uri.startsWith("#")) return [];
    return [{ line, uri, attributes: hlsAttributes(line) }];
  });
  return variants.find(({ attributes }) => /\b(?:avc1|avc3)\b/i.test(attributes.get("CODECS") ?? "")) ??
    variants.find(({ attributes }) => attributes.has("RESOLUTION")) ?? variants[0];
}

async function downloadHls(
  root: URL,
  response: Response,
  folder: string,
  load: LoadMedia,
  budget: Budget,
  controller: AbortController,
  signal: AbortSignal,
) {
  const playlists = new Map<string, string>();
  const ancestors = new Set<string>();
  const assets = new Map<string, string>();
  let playlistIndex = 0;

  function assetName(value: string, base: URL): string {
    const url = sourceUrl(value, base);
    const existing = assets.get(url.href);
    if (existing) return existing;
    if (assets.size >= MAX_RESOURCES) throw new CacheError("HLS 分片过多，无法保存。", 413);
    const extension = mimeFor(url.pathname) === MIME_TYPES.bin ? ".bin" : extname(url.pathname).toLowerCase();
    const name = `part-${assets.size + 1}${extension}`;
    assets.set(url.href, name);
    return name;
  }

  async function savePlaylist(url: URL, parentResponse?: Response, depth = 0): Promise<string> {
    const previous = playlists.get(url.href);
    if (previous) return previous;
    if (ancestors.has(url.href) || playlists.size + ancestors.size >= MAX_PLAYLISTS || depth >= 5) {
      await parentResponse?.body?.cancel().catch(() => {});
      throw new CacheError("HLS 清单嵌套过多或包含循环。", 422);
    }
    ancestors.add(url.href);
    const name = depth === 0 ? "index.m3u8" : `list-${++playlistIndex}.m3u8`;
    const lines = await readPlaylist(parentResponse ?? await loadMedia(load, url, signal));
    const variant = selectVariant(lines);
    const rewritten: string[] = [];
    if (variant) {
      rewritten.push(...lines.filter((line) => /^#EXT(?:M3U$|-X-(?:VERSION:|INDEPENDENT-SEGMENTS$|START:))/.test(line)));
      for (const line of lines.filter((candidate) => candidate.startsWith("#EXT-X-MEDIA:"))) {
        const attributes = hlsAttributes(line);
        const type = attributes.get("TYPE");
        if (!type || !variant.attributes.has(type) || variant.attributes.get(type) !== attributes.get("GROUP-ID")) continue;
        const uri = attributes.get("URI");
        if (!uri) {
          rewritten.push(line);
          continue;
        }
        const child = await savePlaylist(sourceUrl(uri, url), undefined, depth + 1);
        rewritten.push(replaceUri(line, () => child));
      }
      const child = await savePlaylist(sourceUrl(variant.uri, url), undefined, depth + 1);
      rewritten.push(variant.line, child);
    } else {
      if (!lines.includes("#EXT-X-ENDLIST")) throw new CacheError("这条 HLS 仍在直播，无法离线保存。", 422);
      if (!lines.some((line) => line.length > 0 && !line.startsWith("#"))) {
        throw new CacheError("HLS 清单没有可保存的分片。", 422);
      }
      for (const line of lines) {
        if (!line || /^#EXT-X-(?:PART:|PRELOAD-HINT:|RENDITION-REPORT:|SERVER-CONTROL:)/.test(line)) continue;
        if (line.startsWith("#EXT-X-KEY:")) {
          const attributes = hlsAttributes(line);
          const method = attributes.get("METHOD");
          const keyFormat = attributes.get("KEYFORMAT") ?? "identity";
          if (method !== "NONE" && (method !== "AES-128" || keyFormat !== "identity")) {
            throw new CacheError("这条 HLS 线路的加密格式无法离线保存。", 422);
          }
        }
        rewritten.push(line.startsWith("#")
          ? replaceUri(line, (uri) => assetName(uri, url))
          : assetName(line, url));
      }
    }
    const body = new TextEncoder().encode(rewritten.join("\n") + "\n");
    budget.add(body.byteLength);
    const written = await Bun.write(join(folder, name), body);
    budget.progress.bytes += written;
    ancestors.delete(url.href);
    playlists.set(url.href, name);
    return name;
  }

  await savePlaylist(root, response);
  // Count the chosen variant's unique files, not every reference to a byte range.
  budget.progress.phase = "downloading";
  budget.progress.totalParts = assets.size;
  budget.progress.completedParts = 0;
  const pending = assets.entries();
  async function saveSegments() {
    for (const [url, name] of pending) {
      const segment = await loadMedia(load, new URL(url), signal);
      await writeMedia(segment, join(folder, name), budget);
      budget.progress.completedParts = (budget.progress.completedParts ?? 0) + 1;
    }
  }
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(PARALLEL_SEGMENTS, assets.size) }, async () => {
      try {
        await saveSegments();
      } catch (error) {
        if (!controller.signal.aborted) controller.abort(error);
        throw error;
      }
    }),
  );
  if (workers.some((worker) => worker.status === "rejected")) throw controller.signal.reason;
}

function directExtension(url: URL, response: Response): string {
  const type = contentType(response);
  const urlExtension = extname(url.pathname).toLowerCase();
  const urlType = mimeFor(url.pathname);
  if (type === "application/mp4") return urlType === "audio/mp4" ? ".m4a" : ".mp4";
  if (type === "application/ogg") return urlType === "video/ogg" ? ".ogv" : ".ogg";
  if (/^(?:audio|video)\//.test(type)) {
    if (urlType === type) return urlExtension;
    const extension = Object.entries(MIME_TYPES).find(([, value]) => value === type)?.[0];
    if (extension) return "." + extension;
  }
  if (!type || type === MIME_TYPES.bin || /^(?:audio|video)\//.test(type)) {
    return /^(?:audio|video)\//.test(urlType) ? urlExtension : ".bin";
  }
  throw new CacheError("来源未返回可保存的音频或视频。", 422);
}

async function download(directory: string, id: string, source: URL, load: LoadMedia, progress: DownloadProgress): Promise<CachedMedia> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45 * 60 * 1000)]);
  const response = await loadMedia(load, source, signal);
  const budget = createBudget(progress);
  const hls = isManifest(source, response);
  let name: string;
  if (hls) {
    name = "index.m3u8";
    await downloadHls(source, response, directory, load, budget, controller, signal);
  } else {
    try {
      name = "media" + directExtension(source, response);
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      throw error;
    }
    progress.phase = "downloading";
    const length = decodedLength(response);
    if (length && length <= MAX_BYTES) progress.totalBytes = length;
    await writeMedia(response, join(directory, name), budget);
  }
  return { id, path: `/api/cache/${id}/${name}`, size: budget.size, hls };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function readInfo(folder: string, id: string): Promise<CachedMedia | undefined> {
  try {
    const value: CachedMedia = await Bun.file(join(folder, "info.json")).json();
    const route = CACHE_ROUTE.exec(value.path);
    if (value.id !== id || route?.[1] !== id || !route[2] || !Number.isSafeInteger(value.size) ||
        typeof value.hls !== "boolean") {
      throw new CacheError("缓存记录受损，请移除后重新保存。", 409);
    }
    return value;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function byteRange(header: string | null, size: number): [start: number, end: number] | undefined {
  if (header === null) return [0, size - 1];
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || !(match[1] || match[2]) || !size) return undefined;
  const suffix = match[1] === "";
  const start = suffix ? Math.max(size - Number(match[2]), 0) : Number(match[1]);
  const end = suffix || !match[2] ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start <= end && start < size ? [start, end] : undefined;
}

async function readFile(request: Request, path: string, name: string) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const headers = new Headers({
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "Content-Type": mimeFor(name),
      "X-Content-Type-Options": "nosniff",
    });
    const rangeRequest = request.headers.get("Range");
    const range = byteRange(rangeRequest, size);
    if (!range) {
      headers.set("Content-Range", `bytes */${size}`);
      await file.close();
      return new Response(null, { status: 416, headers });
    }
    const [start, end] = range;
    headers.set("Content-Length", String(end - start + 1));
    if (rangeRequest) headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    const status = rangeRequest ? 206 : 200;
    if (request.method === "HEAD" || !size) {
      await file.close();
      return new Response(null, { status, headers });
    }
    const readable = file.createReadStream({ autoClose: true, start, end });
    return new Response(Readable.toWeb(readable) as unknown as ReadableStream<Uint8Array>, { status, headers });
  } catch (error) {
    await file.close();
    throw error;
  }
}

export function createMediaCache({ directory, load }: { directory: string; load: LoadMedia }) {
  const root = resolve(directory);
  const downloads = new Map<string, { result: Promise<CachedMedia>; progress: DownloadProgress }>();
  const removing = new Set<string>();

  async function save(id: string, source: URL, progress: DownloadProgress): Promise<CachedMedia> {
    const final = join(root, id);
    const previous = await readInfo(final, id);
    if (previous) return previous;
    await mkdir(root, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(root, ".download-"));
    try {
      const cached = await download(staging, id, source, load, progress);
      progress.phase = "verifying";
      await Bun.write(join(staging, "info.json"), JSON.stringify(cached));
      try {
        await rename(staging, final);
      } catch (error) {
        const published = await readInfo(final, id);
        if (!published) throw error;
        return published;
      }
      return cached;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async function remove(id: string, folder: string) {
    const discarded = join(root, `.removed-${crypto.randomUUID()}`);
    removing.add(id);
    try {
      try {
        await rename(folder, discarded);
      } catch (error) {
        if (isMissing(error)) return;
        throw error;
      }
      await rm(discarded, { recursive: true, force: true });
    } finally {
      removing.delete(id);
    }
  }

  return async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const match = CACHE_ROUTE.exec(url.pathname);
    if (url.pathname !== "/api/cache" && !match) return undefined;
    try {
      if (!match && request.method === "POST") {
        checkSize(Number(request.headers.get("Content-Length")), 16 * 1024);
        const { id, path } = await request.json().catch(() => null) ?? {};
        if (typeof id !== "string" || !CACHE_ID.test(id) || typeof path !== "string" || !path.startsWith("/")) {
          return cacheJson({ error: "缓存请求无效。" }, 400);
        }
        const source = sourceUrl(path, url);
        if (removing.has(id)) return cacheJson({ error: "这个缓存正在删除，请稍后重试。" }, 409);
        let job = downloads.get(id);
        if (!job) {
          if (downloads.size >= MAX_DOWNLOADS) return cacheJson({ error: "正在保存其他媒体，请稍后重试。" }, 429);
          const progress: DownloadProgress = { bytes: 0, phase: "preparing" };
          const result = save(id, source, progress).finally(() => { downloads.delete(id); });
          job = { result, progress };
          downloads.set(id, job);
        }
        return cacheJson(await job.result);
      }
      if (match) {
        const [, id, name] = match;
        const folder = join(root, id);
        if (name && (request.method === "GET" || request.method === "HEAD")) {
          return await readFile(request, join(folder, name), name);
        }
        if (!name && request.method === "GET") {
          const job = downloads.get(id);
          if (job) return cacheJson({ id, pending: true, progress: job.progress }, 202);
          const info = await readInfo(folder, id);
          if (info) return cacheJson(info);
          return cacheJson({ error: "缓存不存在。" }, 404);
        }
        if (!name && request.method === "DELETE") {
          if (downloads.has(id) || removing.has(id)) return cacheJson({ error: "这个缓存正在处理，请稍后重试。" }, 409);
          await remove(id, folder);
          return cacheJson({});
        }
      }
      return cacheJson({ error: "缓存操作不受支持。" }, 405);
    } catch (error) {
      if (error instanceof CacheError) return cacheJson({ error: error.message }, error.status);
      if (isMissing(error)) return cacheJson({ error: "缓存不存在。" }, 404);
      return cacheJson({ error: "缓存操作失败，请检查存储空间和来源后重试。" }, 502);
    }
  };
}
