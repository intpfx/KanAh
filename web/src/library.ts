import { cachePrefix, prepareCacheWorker } from "./browser-cache";
import {
  emptyLibrary, localMovies, xiguaSource,
  type Library, type MovieDetails, type MovieInfo, type MovieSource, type Stream, type Track, type TrackAssets,
} from "./content";

export type PlaybackKind = "vod" | "music";
export type View = PlaybackKind | "settings";

export interface MediaItem {
  key: string;
  kind: PlaybackKind;
  title: string;
  subtitle: string;
  poster?: string;
  streams: Stream[];
  movie?: { sourceId: string; id: string; lineId: string; episodeId: string };
  track?: Track;
}

export interface Progress {
  item: MediaItem;
  position: number;
  duration: number;
  finished: boolean;
  updated: number;
}

export interface SavedMedia {
  browser?: boolean;
  id: string;
  item: MediaItem;
  path?: string;
  size?: number;
  hls?: boolean;
  lyric?: string;
  translation?: string;
}

export interface CacheInfo { id: string; path: string; size: number; hls: boolean }
export interface Catalog { items: MovieInfo[]; categories: { id: string; name: string }[]; hasMore: boolean }
export interface SearchTracks { tracks: Track[]; hasMore: boolean }

const namespace = "kanah-web:v1:";

export function readLocal<T>(name: string, fallback: T): T {
  try {
    const value = localStorage.getItem(namespace + name);
    return value ? JSON.parse(value) as T : fallback;
  } catch {
    return fallback;
  }
}

export function saveLocal<T>(name: string, value: T) {
  try {
    localStorage.setItem(namespace + name, JSON.stringify(value));
  } catch {
    throw new Error("浏览器存储空间不足或被禁用。");
  }
}

export function savePreference<T>(name: string, value: T) {
  try { saveLocal(name, value); } catch { /* Keep the working session when storage is unavailable. */ }
}

export function isXiguaSource(source: MovieSource) {
  return source.url.replace(/\/+$/, "") === xiguaSource.url.replace(/\/+$/, "");
}

export function withBuiltinSources(library: Library): Library {
  if (library.sources.some(isXiguaSource)) return library;
  return { ...library, sources: [xiguaSource, ...library.sources] };
}

export function getLibrary() {
  return withBuiltinSources(readLocal("library", emptyLibrary));
}

export function defaultMovieSource(library: Library) {
  return library.sources.find(isXiguaSource) ?? xiguaSource;
}

export function getView(): View {
  const hash = location.hash.slice(1);
  if (hash === "vod" || hash === "music" || hash === "settings") return hash;
  if (hash === "live") return "vod";
  const saved = readLocal<string>("view", "vod");
  return saved === "music" || saved === "settings" ? saved : "vod";
}

export async function api<T>(path: string, options: {
  data?: object; method?: "GET" | "POST" | "DELETE"; signal?: AbortSignal;
} = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? (options.data ? "POST" : "GET"),
      headers: options.data ? { "Content-Type": "application/json" } : undefined,
      body: options.data ? JSON.stringify(options.data) : undefined,
      signal: options.signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new Error("无法连接看啊服务，请检查 Bun 是否正在运行。");
  }
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(json.error || "请求失败，请稍后重试。");
  return json as T;
}

export function movieCatalog(source: MovieSource, query: string, categoryId: string, page: number, signal?: AbortSignal) {
  return api<Catalog>("/api/vod/catalog", { data: { source, query, categoryId, page }, signal });
}

export function movieLanding(source: MovieSource, signal?: AbortSignal) {
  return api<Catalog>("/api/vod/catalog", { data: { source, landing: true }, signal });
}

export function movieDetails(library: Library, sourceId: string, id: string, signal?: AbortSignal): Promise<MovieDetails> {
  if (sourceId === localMovies) {
    const movie = library.movies.find(item => item.id === id);
    if (movie) return Promise.resolve(movie);
  }
  const source = library.sources.find(item => item.id === sourceId);
  if (!source) return Promise.reject(new Error("影视来源已移除，可在缓存中查看已保存的剧集。"));
  return api<MovieDetails>("/api/vod/detail", { data: { source, id }, signal });
}

export function episodeItem(library: Library, details: MovieDetails, sourceId: string, lineIndex: number, episodeIndex: number): MediaItem {
  const line = details.lines[lineIndex];
  const episode = line.episodes[episodeIndex];
  const source = library.sources.find(item => item.id === sourceId);
  const apiHeaders = source && new URL(source.url).origin === new URL(episode.url).origin ? source?.headers : undefined;
  return {
    key: JSON.stringify(["vod", sourceId, details.id, line.id, episode.id]),
    kind: "vod",
    title: details.title,
    subtitle: episode.label,
    poster: episode.poster || details.poster,
    streams: [{ url: episode.url, hls: episode.hls, headers: apiHeaders }],
    movie: { sourceId, id: details.id, lineId: line.id, episodeId: episode.id },
  };
}

export function searchTracks(query: string, page: number, signal?: AbortSignal) {
  return api<SearchTracks>("/api/music/search", { data: { query, page }, signal });
}

export function trackAssets(track: Track, signal?: AbortSignal): Promise<TrackAssets> {
  if (track.url) return Promise.resolve({
    url: track.url, cover: track.cover || "", lyric: track.lyric || "", translation: "",
  });
  return api<TrackAssets>("/api/music/track", {
    data: { id: track.id, coverId: track.coverId || "", lyricId: track.lyricId || "" }, signal,
  });
}

export function trackItem(track: Track, assets: TrackAssets): MediaItem {
  return {
    key: musicKey(track),
    kind: "music",
    title: track.title,
    subtitle: track.artist,
    poster: assets.cover,
    streams: assets.url ? [{ url: assets.url }] : [],
    track,
  };
}

export function musicKey(track: Track) {
  return JSON.stringify(["music", track.id]);
}

export function localTracks(library: Library) {
  return library.tracks;
}

export function playbackPath(stream: Stream, signal?: AbortSignal): Promise<string> {
  if (stream.url.startsWith(cachePrefix)) return prepareCacheWorker().then(() => stream.url);
  if (stream.url.startsWith("/api/cache/") || stream.url.startsWith("/api/media/")) return Promise.resolve(stream.url);
  return api<{ path: string }>("/api/media", {
    data: { url: stream.url, headers: stream.headers, hls: stream.hls }, signal,
  }).then(result => result.path);
}

export function durableItem(item: MediaItem): MediaItem {
  const track = item.track && { ...item.track, url: undefined, lyric: undefined };
  return { ...item, streams: [], track };
}

export function withSavedPlayback(item: MediaItem, saved?: SavedMedia): MediaItem {
  if (!saved?.path) return item;
  return { ...item, streams: [{ url: saved.path, hls: saved.hls }] };
}

// Pin a single completed video. Never keep a network fallback, including when
// the download finished while the original stream was already playing.
export function mirrorPlayback(item: MediaItem, saved?: SavedMedia) {
  if (item.kind !== "vod" || !saved?.path || saved.item.key !== item.key ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(saved.id)) return;
  const base = (saved.browser ? cachePrefix : "/api/cache/") + saved.id + "/";
  if (!saved.path.startsWith(base)) return;
  const file = saved.path.slice(base.length);
  if (saved.hls ? file !== "index.m3u8" : !/^media\.[a-z0-9]{1,6}$/.test(file)) return;
  return withSavedPlayback(item, saved);
}
