import { boundedText, httpUrl, requireSuccess, SourceError, sourceHeaders, upstreamRequest } from "./upstream";

const SESSION_TTL = 60 * 60 * 1_000;
const MAX_SESSIONS = 32;
const MAX_RESOURCES = 32_768;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const RELAY_PATH = /^\/api\/media\/([a-f\d-]{36})\/([a-f\d]{28}(?:\.[a-z\d]+)?)$/;
const MEDIA_EXTENSIONS = new Set(["aac", "ac3", "flac", "m4a", "m4s", "mp3", "mp4", "ogg", "opus", "ts", "vtt", "wav", "webm"]);
const MANIFEST_TAGS = new Set(["EXT-X-MEDIA", "EXT-X-I-FRAME-STREAM-INF", "EXT-X-IMAGE-STREAM-INF", "EXT-X-RENDITION-REPORT"]);
const HLS_TYPE = "application/vnd.apple.mpegurl";

type MediaResource = { url: URL; hls: boolean };

type Session = {
  id: string;
  root: URL;
  headers: Headers;
  resources: Map<string, MediaResource>;
  touchedAt: number;
};

const sessions = new Map<string, Session>();

function refreshSession(session: Session) {
  sessions.delete(session.id);
  session.touchedAt = Date.now();
  sessions.set(session.id, session);
}

function relayPath(session: Session, url: URL, hls: boolean): string {
  hls ||= /\.m3u8$/i.test(url.pathname);
  const hash = new Bun.CryptoHasher("sha256").update(`${Number(hls)}:${url.href}`).digest("hex").slice(0, 28);
  const extension = url.pathname.toLowerCase().match(/\.([a-z\d]+)$/)?.[1];
  const filename = hash + (hls ? ".m3u8" : extension && MEDIA_EXTENSIONS.has(extension) ? `.${extension}` : "");
  if (!session.resources.has(filename)) {
    if (session.resources.size >= MAX_RESOURCES) {
      throw new SourceError("播放清单引用过多，请重新打开该来源", 502);
    }
    session.resources.set(filename, { url, hls });
  }
  return `/api/media/${session.id}/${filename}`;
}

export function registerMedia(body: Record<string, unknown>): { path: string } {
  const root = httpUrl(body.url);
  const headers = sourceHeaders(body.headers);
  if (body.hls !== undefined && typeof body.hls !== "boolean") throw new SourceError("播放格式无效");
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.touchedAt > SESSION_TTL) sessions.delete(id);
  }
  if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
  const session = { id: crypto.randomUUID(), root, headers, resources: new Map(), touchedAt: now };
  const path = relayPath(session, root, body.hls === true);
  sessions.set(session.id, session);
  return { path };
}

function rewriteManifest(text: string, base: URL, session: Session): string {
  const lines = text.trimStart().split(/\r?\n/);
  if (lines[0]?.trim() !== "#EXTM3U") throw new SourceError("来源未返回有效的 HLS 播放清单", 502);

  function relocate(value: string, hls: boolean) {
    try {
      return relayPath(session, httpUrl(value, base), hls);
    } catch (error) {
      if (error instanceof SourceError && error.status === 502) throw error;
      throw new SourceError("播放清单包含不支持的资源地址", 502);
    }
  }

  let expectVariant = false;
  // Variant reloads, initialization segments, keys, alternate tracks, and low-latency parts
  // must follow the same relay policy as each plain segment URI.
  return lines.flatMap(line => {
    const clean = line.trim();
    if (!clean) return [clean];
    if (!clean.startsWith("#")) {
      const url = relocate(clean, expectVariant);
      expectVariant = false;
      return [url];
    }
    if (clean.startsWith("#EXT-X-STREAM-INF:")) expectVariant = true;
    const colon = clean.indexOf(":");
    if (colon < 1 || !clean.startsWith("#EXT-X-")) return [clean];
    const tag = clean.slice(1, colon);
    if (tag === "EXT-X-CONTENT-STEERING") return [];
    const attributes = clean.slice(colon + 1).replace(/(^|,)([A-Z0-9-]+)=("[^"]*"|[^,]*)/g,
      (original: string, separator: string, name: string, value: string) => {
        if (name !== "URI") return original;
        const uri = value.startsWith('"') ? value.slice(1, -1) : value;
        return `${separator}URI="${relocate(uri, MANIFEST_TAGS.has(tag))}"`;
      });
    return [`#${tag}:${attributes}`];
  }).join("\n");
}

function relayTarget(resource: MediaResource, incoming: URL): URL {
  if (!resource.hls) return resource.url;
  const options = [
    ["_HLS_msn", /^\d{1,20}$/],
    ["_HLS_part", /^\d{1,10}$/],
    ["_HLS_skip", /^(?:YES|v2)$/],
  ] as const;
  let url = resource.url;
  for (const [name, pattern] of options) {
    const value = incoming.searchParams.get(name);
    if (value && pattern.test(value)) {
      if (url === resource.url) url = new URL(resource.url);
      url.searchParams.set(name, value);
    }
  }
  return url;
}

function responseHeaders(type: string) {
  return new Headers({
    "Content-Type": type,
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  });
}

function playbackContentType(type: string, extension: string): string {
  if (/^(?:audio|video)\/[\w.+-]+$/.test(type) ||
      /^(?:application\/(?:mp4|json)|text\/vtt|image\/(?:avif|gif|jpeg|png|webp))$/.test(type)) {
    return type;
  }
  const knownTypes: Record<string, string> = {
    mp4: "video/mp4", m4s: "video/mp4", m4a: "audio/mp4", mp3: "audio/mpeg",
    aac: "audio/aac", ts: "video/mp2t", vtt: "text/vtt", webm: "video/webm",
  };
  return knownTypes[extension] ?? "application/octet-stream";
}

export async function relayMedia(request: Request, url: URL): Promise<Response | undefined> {
  const match = RELAY_PATH.exec(url.pathname);
  if (!match) return;
  if (request.method !== "GET" && request.method !== "HEAD") throw new SourceError("此接口仅支持 GET 和 HEAD", 405);
  const session = sessions.get(match[1]!);
  if (!session || Date.now() - session.touchedAt > SESSION_TTL) {
    if (session) sessions.delete(session.id);
    throw new SourceError("播放会话已过期，请重新打开该媒体", 404);
  }
  const resource = session.resources.get(match[2]!);
  if (!resource) throw new SourceError("未找到播放资源", 404);
  refreshSession(session);

  const range = resource.hls ? undefined : request.headers.get("range") ?? undefined;
  if (range && !/^bytes=(?:\d{1,20}-\d{0,20}|-\d{1,20})$/.test(range)) {
    throw new SourceError("媒体范围无效", 416);
  }
  const ifRange = range ? request.headers.get("if-range")?.slice(0, 256) : undefined;
  const initial = relayTarget(resource, url);
  const result = await upstreamRequest(initial, {
    root: session.root, headers: session.headers, method: request.method, range, ifRange, signal: request.signal,
  });
  if (result.status === 403 && result.body) {
    const notice = await boundedText(result, 8192, AbortSignal.any([
      request.signal, AbortSignal.timeout(1500),
    ])).catch(() => "");
    if (/the region has been denied\b/i.test(notice)) {
      throw new SourceError("视频来源限制了当前服务器所在地区，请切换可用的影视来源。", 502);
    }
  }
  const type = result.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  const isManifest = resource.hls || /\.m3u8$/i.test(result.url.pathname) ||
    /^(?:audio|application)\/(?:vnd\.apple\.|x-)?mpegurl$/.test(type);
  if (isManifest) {
    requireSuccess(result);
    const headers = responseHeaders(HLS_TYPE);
    if (request.method === "HEAD") {
      void result.body?.cancel().catch(() => {});
      return new Response(null, { headers });
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]);
    const text = await boundedText(result, MAX_MANIFEST_BYTES, signal);
    return new Response(rewriteManifest(text, result.url, session), { headers });
  }

  if (result.status !== 416) requireSuccess(result);
  const extension = result.url.pathname.toLowerCase().match(/\.([a-z\d]+)$/)?.[1] ?? "";
  const headers = responseHeaders(playbackContentType(type, extension));
  for (const name of ["accept-ranges", "content-encoding", "content-length", "content-range", "etag", "last-modified"]) {
    const value = result.headers.get(name);
    if (value) headers.set(name, value);
  }
  const includeBody = request.method !== "HEAD" && result.status !== 204 && result.status !== 205;
  if (!includeBody) void result.body?.cancel().catch(() => {});
  return new Response(includeBody ? result.body : null, { status: result.status, headers });
}
