export type SourceHeaders = Record<string, string>;

export interface Stream {
  url: string;
  hls?: boolean;
  headers?: SourceHeaders;
}

export interface MovieInfo {
  id: string;
  title: string;
  poster: string;
  description: string;
  year: string;
  remarks: string;
}

export interface Episode extends Stream {
  id: string;
  label: string;
  poster?: string;
}

export interface MovieDetails extends MovieInfo {
  lines: { id: string; label: string; episodes: Episode[] }[];
}

export interface MovieSource {
  id: string;
  name: string;
  url: string;
  headers?: SourceHeaders;
  ext?: string;
  searchable?: boolean;
}

export interface Track {
  id: string;
  title: string;
  artist: string;
  album: string;
  coverId?: string;
  lyricId?: string;
  url?: string;
  cover?: string;
  lyric?: string;
}

export interface TrackAssets {
  url: string;
  cover: string;
  lyric: string;
  translation: string;
}

export interface Library {
  sources: MovieSource[];
  movies: MovieDetails[];
  tracks: Track[];
}

export const emptyLibrary: Library = { sources: [], movies: [], tracks: [] };
export const localMovies = "local";
export const xiguaSource: MovieSource = {
  id: "xigua",
  name: "西瓜资源站",
  url: "https://xgzy8.tv/api.php/provide/vod/from/xiguam3u8/at/json/",
};

export function httpUrl(value: string, base?: string): string | undefined {
  if (!value.trim() || value.length > 8192) return;
  try {
    const url = new URL(value.trim(), base);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) {
      url.hash = "";
      return url.href;
    }
  } catch {
    return;
  }
}

export function isHls(url: string) {
  return /\.m3u8?(?:$|[?#])/i.test(url);
}

export function stableId(value: string) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

export function parseMovieSources(value: string): MovieSource[] {
  let entries: unknown[];
  try {
    const data = JSON.parse(value);
    entries = Array.isArray(data) ? data : Array.isArray(data?.sites) ? data.sites : [data];
  } catch {
    throw new Error("请粘贴 TVBox JSON 配置。");
  }
  const seen = new Set<string>();
  const sources: MovieSource[] = [];
  for (const site of entries) {
    if (!site || typeof site !== "object") continue;
    const fields = site as Record<string, unknown>;
    if (String(fields.type) !== "1" || typeof fields.api !== "string") continue;
    const url = httpUrl(fields.api);
    if (!url || seen.has(url)) continue;
    const name = typeof fields.name === "string" ? fields.name.trim().slice(0, 120) : "";
    const headers = fields.header ?? fields.headers;
    sources.push({
      id: crypto.randomUUID(),
      name: name || new URL(url).hostname,
      url,
      headers: headers && typeof headers === "object" && !Array.isArray(headers)
        ? Object.fromEntries(Object.entries(headers).filter(([, val]) => typeof val === "string"))
        : undefined,
      ext: typeof fields.ext === "string" ? fields.ext.slice(0, 8192) : undefined,
      searchable: !["0", "false"].includes(String(fields.searchable)),
    });
    seen.add(url);
    if (sources.length >= 32) break;
  }
  if (!sources.length) throw new Error("配置里没有 HTTP(S) 的 TVBox type 1 来源。");
  return sources;
}

export interface LyricLine { time: number; text: string; translation?: string }

export function parseLyrics(original: string, translation = ""): LyricLine[] {
  function timed(input: string): LyricLine[] {
    const offset = Number(input.match(/\[offset:([+-]?\d+)\]/i)?.[1] || 0) / 1000;
    const lines: LyricLine[] = [];
    for (const line of input.split(/\r?\n/)) {
      const tags = Array.from(line.matchAll(/\[(\d+):(\d{1,2})(?:[.:](\d{1,3}))?\]/g));
      const text = line.replace(/^(?:\[[^\]]+\])+/, "").trim();
      if (!text) continue;
      for (const [, minutes, seconds, fraction] of tags) {
        const time = Number(minutes) * 60 + Number(seconds) + Number("0." + (fraction || "0"));
        lines.push({ time: Math.max(0, time + offset), text });
      }
    }
    return lines.sort((a, b) => a.time - b.time);
  }
  const lines = timed(original);
  if (!lines.length) return [];
  const translated = new Map(timed(translation).map(line => [Math.round(line.time * 100), line.text]));
  return lines.map(line => ({ ...line, translation: translated.get(Math.round(line.time * 100)) }));
}

export function activeLyricIndex(lines: LyricLine[], time: number) {
  let index = -1;
  while (index + 1 < lines.length && lines[index + 1].time <= time) index++;
  return index;
}

export function matches(word: string, ...values: string[]) {
  const query = word.trim().toLocaleLowerCase().replace(/\s+/g, "");
  return values.join(" ").toLocaleLowerCase().replace(/\s+/g, "").includes(query);
}

export function formatTime(seconds: number) {
  const value = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const pad = (number: number) => String(number).padStart(2, "0");
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor(value / 60) % 60;
  return (hours ? hours + ":" + pad(minutes) : minutes) + ":" + pad(value % 60);
}
