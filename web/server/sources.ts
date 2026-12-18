import { GD_API, GD_RESPONSE_LIMIT, readGdLinuxJson, readGdWebJson, useGdWebView } from "./gd-web";
import { retryAfterMs, retryHeader, transientStatuses } from "../shared/cache-response";
import { registerMedia, relayMedia } from "./relay";
import { boundedText, httpUrl, requireSuccess, SourceError, sourceHeaders, temporaryNetworkFailure, upstreamRequest } from "./upstream";

type JsonObject = Record<string, unknown>;
type ApiInput = { body: JsonObject; signal: AbortSignal };

const MIB = 1024 * 1024;
const GD_PAGE_SIZE = 8;
const POSITIVE_INTEGER = /^[1-9]\d*$/;

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function scalar(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

function optionalText(value: unknown, maximum: number, error: string): string {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > maximum) throw new SourceError(error);
  return value.trim();
}

function pageNumber(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 10_000) {
    throw new SourceError("页码无效");
  }
  return value;
}

function fieldInteger(value: unknown): number {
  const text = scalar(value);
  return POSITIVE_INTEGER.test(text) ? Number(text) : 0;
}

function plainText(value: unknown, maximum: number): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return scalar(value)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]+>/g, " ")
    .replace(/&([a-z]+|#x[\da-f]+|#\d+);/gi, (entity, key: string) => {
      if (key[0] !== "#") return Object.hasOwn(entities, key.toLowerCase()) ? entities[key.toLowerCase()]! : entity;
      const hexadecimal = key[1]?.toLowerCase() === "x";
      const codepoint = Number.parseInt(key.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
      return codepoint > 0 && codepoint <= 0x10ffff ? String.fromCodePoint(codepoint) : entity;
    }).replace(/\s+/g, " ").trim().slice(0, maximum);
}

function optionalHttpUrl(value: unknown, base: URL): URL | undefined {
  try {
    return httpUrl(value, base);
  } catch {
    return undefined;
  }
}

async function readJson(response: Awaited<ReturnType<typeof upstreamRequest>>, limit: number, signal: AbortSignal): Promise<unknown> {
  requireSuccess(response);
  const text = await boundedText(response, limit, signal);
  try {
    return JSON.parse(text);
  } catch {
    throw new SourceError("来源未返回有效的 JSON 数据", 502);
  }
}

function vodSource(value: unknown) {
  const source = object(value);
  if (!source) throw new SourceError("请选择有效的影视来源");
  return {
    url: httpUrl(source.url),
    headers: sourceHeaders(source.headers),
    ext: optionalText(source.ext, 32_768, "来源扩展参数过长"),
  };
}

type VodSource = ReturnType<typeof vodSource>;

function catalogTitle(row: JsonObject, id: string, base: URL) {
  return {
    id,
    title: plainText(row.vod_name, 512) || "未命名影片",
    poster: optionalHttpUrl(row.vod_pic, base)?.href ?? "",
    description: plainText(row.vod_content ?? row.vod_blurb, 8_192),
    year: plainText(row.vod_year, 128),
    remarks: plainText(row.vod_remarks, 512),
  };
}

async function loadVod(source: VodSource, parameters: Record<string, string> | undefined, signal: AbortSignal) {
  const url = new URL(source.url);
  const headers = new Headers(source.headers);
  let body: string | undefined;
  if (parameters) {
    for (const key of ["t", "ids", "wd", "quick", "pg", "extend", "f"]) url.searchParams.delete(key);
    if (parameters.ac !== undefined) url.searchParams.delete("ac");
    const values = { ...parameters };
    if (source.ext) values.extend = source.ext;
    if (source.ext.length > 1000) {
      body = new URLSearchParams(values).toString();
      headers.set("Content-Type", "application/x-www-form-urlencoded");
    } else {
      for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
    }
  }

  const response = await upstreamRequest(url, { signal, headers, method: body === undefined ? "GET" : "POST", body });
  const data = object(await readJson(response, (parameters?.ids ? 4 : 2) * MIB, signal));
  if (!data || !("list" in data || "class" in data) ||
      ("list" in data && !Array.isArray(data.list)) || ("class" in data && !Array.isArray(data.class))) {
    throw new SourceError("来源未返回兼容的 MacCMS JSON 影视目录", 502);
  }
  if ("code" in data && !["1", "200"].includes(scalar(data.code))) {
    throw new SourceError("影视来源返回错误状态，请检查来源设置", 502);
  }
  return { data, base: response.url };
}

function rows(value: unknown, maximum: number): JsonObject[] {
  if (!Array.isArray(value)) return [];
  if (value.length > maximum) throw new SourceError("来源条目超过容量限制", 502);
  return value.flatMap(row => {
    const item = object(row);
    return item ? [item] : [];
  });
}

async function hydrateMissingArt(items: ReturnType<typeof catalogTitle>[], source: VodSource, signal: AbortSignal) {
  const missing = items.filter(item => !item.poster && !item.id.includes(","));
  for (let index = 0; index < missing.length; index += 40) {
    const batch = missing.slice(index, index + 40);
    try {
      const { data, base } = await loadVod(source, { ac: "detail", ids: batch.map(item => item.id).join(",") }, signal);
      const details = new Map(rows(data.list, 200).map(row => [scalar(row.vod_id), row]));
      for (const item of batch) {
        const row = details.get(item.id);
        if (!row) continue;
        const detail = catalogTitle(row, item.id, base);
        item.poster = detail.poster;
        item.year ||= detail.year;
        item.description ||= detail.description;
      }
    } catch {
      if (signal.aborted) throw signal.reason;
      // Artwork is optional when a source only serves the abbreviated catalog.
    }
  }
}

async function vodCatalog({ body, signal }: ApiInput) {
  const source = vodSource(body.source);
  let query = optionalText(body.query, 200, "搜索词过长");
  const category = optionalText(body.categoryId, 256, "分类无效");
  const page = pageNumber(body.page);
  let parameters: Record<string, string> | undefined;
  if (query) {
    if (source.url.hostname === "xgzy8.tv") query = query.replace(/(?<=[㐀-鿿])\s+(?=[㐀-鿿])/gu, "");
    parameters = { wd: query, quick: "false", extend: source.ext };
    if (page > 1) parameters.pg = String(page);
  } else if (category || page > 1) {
    parameters = { ac: "detail", pg: String(page) };
    if (category) parameters.t = category;
  }

  const { data, base } = await loadVod(source, parameters, signal);
  const itemRows = rows(data.list, 200);
  const categories = new Map<string, string>();
  for (const row of rows(data.class, 256)) {
    const id = scalar(row.type_id ?? row.id);
    if (id && id.length <= 256 && !categories.has(id)) {
      categories.set(id, plainText(row.type_name ?? row.name, 512) || id);
    }
  }
  const items = new Map<string, ReturnType<typeof catalogTitle>>();
  for (const row of itemRows) {
    const id = scalar(row.vod_id);
    if (id && id.length <= 256 && !items.has(id)) items.set(id, catalogTitle(row, id, base));
  }
  const list = [...items.values()];
  if (body.landing !== true) await hydrateMissingArt(list, source, signal);
  const pageCount = fieldInteger(data.pagecount);
  const limit = fieldInteger(data.limit);
  return {
    items: list,
    categories: [...categories].map(([id, name]) => ({ id, name })),
    hasMore: list.length > 0 && (pageCount ? page < pageCount : !limit || itemRows.length >= limit),
  };
}

function stableId(...parts: string[]): string {
  return new Bun.CryptoHasher("sha256").update(parts.join("\0")).digest("hex").slice(0, 24);
}

function normalizeName(value: string): string {
  return value.trim().replace(/\s+/g, " ").normalize("NFC");
}

function occurrences(values: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of values) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

function mediaLines(row: JsonObject, base: URL) {
  const groups = scalar(row.vod_play_url).split("$$$");
  if (groups.length > 64) throw new SourceError("播放线路过多", 502);
  const names = scalar(row.vod_play_from).split("$$$").map(normalizeName);
  const counts = occurrences(names);
  let episodeCount = 0;
  return groups.flatMap((group, lineIndex) => {
    const rawName = names[lineIndex] ?? "";
    const label = rawName.slice(0, 512) || `线路 ${lineIndex + 1}`;
    const lineId = rawName && counts.get(rawName) === 1 ? stableId(rawName) : stableId(String(lineIndex), group);
    const records = group.split("#");
    episodeCount += records.length;
    if (episodeCount > 2_000) throw new SourceError("影视剧集过多", 502);
    const parsed = records.flatMap((record, episodeIndex) => {
      const separator = /^(?:https?:\/\/|\/)/i.test(record.trim()) ? -1 : record.indexOf("$");
      const locator = record.slice(separator + 1).trim();
      if (!locator || /[\s<>]/.test(locator)) return [];
      const url = optionalHttpUrl(locator, base);
      if (!url) return [];
      const name = separator < 0 ? "" : normalizeName(record.slice(0, separator)).slice(0, 512);
      return [{ url, name, episodeIndex }];
    });
    const episodeNames = occurrences(parsed.map(record => record.name));
    const episodes = parsed.map(({ url, name, episodeIndex }) => {
      const id = name && episodeNames.get(name) === 1 ? stableId(name) : stableId(String(episodeIndex), url.href);
      const hls = /\.m3u8$/i.test(url.pathname) || (/m3u8/i.test(rawName) && !/\.(?:mp4|webm|mov)$/i.test(url.pathname));
      return { id, label: name || String(episodeIndex + 1).padStart(2, "0"), url: url.href, hls };
    });
    return episodes.length ? [{ id: lineId, label, episodes }] : [];
  });
}

async function vodDetail({ body, signal }: ApiInput) {
  const source = vodSource(body.source);
  const id = optionalText(body.id, 256, "作品引用无效");
  if (!id) throw new SourceError("请选择有效的作品");
  const { data, base } = await loadVod(source, { ac: "detail", ids: id }, signal);
  const matches = rows(data.list, 200).filter(row => scalar(row.vod_id) === id);
  const row = matches[0];
  if (!row || matches.length > 1) throw new SourceError("来源未返回选定作品，或作品已经下架", 404);
  return { ...catalogTitle(row, id, base), lines: mediaLines(row, base) };
}

function gdBase() {
  return httpUrl(Bun.env.KANAH_MUSIC_API || GD_API);
}

async function gdHttpRequest(url: URL, signal: AbortSignal) {
  const headers = new Headers({
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  });
  const response = await upstreamRequest(url, { headers, signal });
  if (response.headers.get("cf-mitigated") === "challenge") {
    void response.body?.cancel().catch(() => {});
    throw new SourceError(`GD 音乐台的 API 要求网站验证（HTTP ${response.status}）`, 502);
  }
  if (response.status === 401 || response.status === 403 || response.status === 429) {
    void response.body?.cancel().catch(() => {});
    const reason = response.status === 429 ? "请求过于频繁" : "访问受限";
    throw new SourceError(`GD 音乐台${reason}（HTTP ${response.status}）`, 502);
  }
  return readJson(response, GD_RESPONSE_LIMIT, signal);
}

type GdParams = Record<string, string>;

async function gdRequest(base: URL, signal: AbortSignal, primary: GdParams, ...related: (GdParams | undefined)[]) {
  const toUrl = (params: GdParams) => {
    const url = new URL(base);
    for (const [key, value] of Object.entries({ source: "netease", ...params })) url.searchParams.set(key, value);
    return url;
  };
  const url = toUrl(primary);
  const metadata = related.map(params => params && toUrl(params));
  if (useGdWebView(base)) return readGdWebJson(url, signal, metadata);
  if (process.platform === "linux" && Bun.env.KANAH_GD_WEBKITGTK === "1" && base.href === GD_API) {
    return readGdLinuxJson(url, signal, metadata);
  }
  return Promise.all([
    gdHttpRequest(url, signal),
    ...metadata.map(address => address && gdHttpRequest(address, signal).catch(() => undefined)),
  ]);
}

function gdId(value: unknown): string {
  const id = scalar(value);
  return /^[A-Za-z0-9_-]{1,40}$/.test(id) ? id : "";
}

async function musicSearch({ body, signal }: ApiInput) {
  const query = optionalText(body.query, 200, "搜索词过长");
  if (!query) throw new SourceError("请输入歌名或歌手");
  const page = pageNumber(body.page);
  const [data] = await gdRequest(gdBase(), signal, { types: "search", name: query, count: String(GD_PAGE_SIZE), pages: String(page) });
  if (!Array.isArray(data)) throw new SourceError("音乐服务未返回有效的搜索结果", 502);
  const seen = new Set<string>();
  const tracks = data.slice(0, GD_PAGE_SIZE).flatMap(value => {
    const row = object(value);
    const id = gdId(row?.id);
    const title = scalar(row?.name).slice(0, 160);
    if (!row || !id || !title || seen.has(id)) return [];
    seen.add(id);
    const artist = Array.isArray(row.artist) ? row.artist.slice(0, 8).map(scalar).filter(Boolean).join(" / ") : scalar(row.artist);
    return [{
      id, title, artist: artist.slice(0, 512), album: scalar(row.album).slice(0, 160),
      coverId: scalar(row.pic_id).slice(0, 512), lyricId: scalar(row.lyric_id).slice(0, 512),
    }];
  });
  return { tracks, hasMore: tracks.length > 0 && data.length >= GD_PAGE_SIZE };
}

function trustedMusicAsset(value: unknown, base: URL): string {
  const candidate = scalar(value);
  const url = candidate.startsWith("http://") || candidate.startsWith("https://") ? optionalHttpUrl(candidate, base) : undefined;
  if (!url) return "";
  if (url.protocol === "https:" && (url.hostname === "music.126.net" || url.hostname.endsWith(".music.126.net"))) {
    return url.href;
  }
  return Bun.env.KANAH_MUSIC_API && url.origin === base.origin ? url.href : "";
}

async function musicTrack({ body, signal }: ApiInput) {
  const id = gdId(body.id);
  if (!id) throw new SourceError("歌曲引用无效");
  const coverId = optionalText(body.coverId, 512, "封面引用无效");
  const lyricId = optionalText(body.lyricId, 512, "歌词引用无效");
  const base = gdBase();
  const [stream, artworkData, lyricsData] = await gdRequest(base, signal,
    { types: "url", id, br: "128" },
    coverId && !coverId.includes("://") ? { types: "pic", id: coverId, size: "500" } : undefined,
    lyricId ? { types: "lyric", id: lyricId } : undefined,
  );
  const url = trustedMusicAsset(object(stream)?.url, base);
  if (!url) throw new SourceError("当前歌曲未提供可播放音频", 502);
  const artwork = object(artworkData);
  const lyrics = object(lyricsData);
  return {
    url,
    cover: trustedMusicAsset(artwork?.url ?? coverId, base),
    lyric: scalar(lyrics?.lyric).slice(0, 100_000),
    translation: scalar(lyrics?.tlyric).slice(0, 100_000),
  };
}

const endpoints = new Map<string, (input: ApiInput) => unknown>([
  ["/api/vod/catalog", vodCatalog],
  ["/api/vod/detail", vodDetail],
  ["/api/music/search", musicSearch],
  ["/api/music/track", musicTrack],
  ["/api/media", ({ body }) => registerMedia(body)],
]);

function apiResponse(body: unknown, status = 200, allow?: string) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  });
  if (allow) headers.set("Allow", allow);
  return Response.json(body, { status, headers });
}

export async function handleSourceApi(request: Request): Promise<Response | undefined> {
  const url = new URL(request.url);
  const action = endpoints.get(url.pathname);
  const repeatable = !action || action === vodCatalog || action === vodDetail;
  try {
    if (!action) return await relayMedia(request, url);
    if (request.method !== "POST") return apiResponse({ error: "此接口仅支持 POST" }, 405, "POST");
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new SourceError("请求格式须为 JSON", 415);
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
    const text = await boundedText(request, 256 * 1024, signal, 413);
    let body: JsonObject | undefined;
    try {
      body = object(JSON.parse(text));
    } catch {
      throw new SourceError("请求不是有效的 JSON");
    }
    if (!body) throw new SourceError("请求须为 JSON 对象");
    return apiResponse(await action({ body, signal }));
  } catch (error) {
    if (error instanceof SourceError) {
      const response = apiResponse({ error: error.message }, error.status, error.status === 405 ? "GET, HEAD" : undefined);
      if (repeatable && error.upstreamStatus && transientStatuses.has(error.upstreamStatus)) {
        response.headers.set(retryHeader, String(error.upstreamStatus));
        if (error.retryAfter && Number.isFinite(retryAfterMs(error.retryAfter))) {
          response.headers.set("Retry-After", error.retryAfter);
        }
      }
      return response;
    }
    if (error instanceof DOMException && error.name === "TimeoutError") {
      return apiResponse({ error: "来源请求超时，请稍后重试" }, 504);
    }
    const response = apiResponse({ error: "无法读取来源，请检查地址、网络和媒体格式" }, 502);
    if (repeatable && temporaryNetworkFailure(error)) response.headers.set(retryHeader, "502");
    return response;
  }
}
