// Both delivery paths persist relative names so offline playback needs neither
// a live source nor a relay session.
import { CacheReadError, directMediaURL, finalMediaURL } from "./cache-source";

const playlistType = "application/vnd.apple.mpegurl";
const maxPlaylistBytes = 2 * 1024 ** 2;
const maxPlaylists = 24;
const maxAssets = 20_000;
async function digest(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

const commonTag = /^#EXT(?:M3U$|-X-(?:VERSION:|INDEPENDENT-SEGMENTS$|START:))/;
const mediaTag = /^#EXT(?:INF:|-X-(?:TARGETDURATION:|MEDIA-SEQUENCE:|DISCONTINUITY-SEQUENCE:|PLAYLIST-TYPE:|I-FRAMES-ONLY$|ENDLIST$|BYTERANGE:|DISCONTINUITY$|PROGRAM-DATE-TIME:|BITRATE:))/;

function attributes(line: string) {
  // Retain quoting, including commas in CODECS and language names. Reject ambiguous
  // URI attributes rather than writing an unreplaced second URL to the local file.
  const start = line.indexOf(":") + 1;
  const pattern = /\s*([A-Z0-9-]+)\s*=\s*("[^"]*"|[^",]+)\s*(?:,|$)/y;
  const fields = new Map<string, string>();
  pattern.lastIndex = start;
  while (pattern.lastIndex < line.length) {
    const match = pattern.exec(line);
    if (!match || fields.has(match[1])) throw new Error("HLS 清单包含无效属性。");
    fields.set(match[1], match[2].trim());
  }
  return {
    get: (key: string) => fields.get(key)?.replace(/^"|"$/g, ""),
    withUri: (name: string) => line.slice(0, start) + Array.from(fields, ([key, value]) =>
      key + "=" + (key === "URI" ? '"' + name + '"' : value)).join(","),
  };
}

async function playlistLines(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxPlaylistBytes) throw new Error("HLS 清单过大。");
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const length = response.headers.get("Content-Length");
  // A CORS playlist can expose the compressed length but hide Content-Encoding.
  if (response.type !== "cors" && length !== null && !response.headers.has("Content-Encoding") && Number(length) !== size) {
    throw new Error("HLS 清单不完整，请重试。");
  }
  const lines = text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw new Error("HLS 清单无效。");
  if (lines.some(line => /^#EXT-X-(?:DEFINE:|SKIP:|GAP$)/.test(line))) {
    throw new Error("这条 HLS 线路无法完整缓存。");
  }
  return lines;
}

function selectVariant(lines: string[]) {
  const variants = lines.flatMap((line, index) => {
    if (!line.startsWith("#EXT-X-STREAM-INF:")) return [];
    const uri = lines[index + 1];
    const attrs = attributes(line);
    if (!uri || uri.startsWith("#") || attrs.get("URI") !== undefined) throw new Error("HLS 画质清单无效。");
    return [{ line, uri, attrs }];
  });
  return variants.find(v => /\b(?:avc1|avc3)\b/i.test(v.attrs.get("CODECS") ?? "")) ??
    variants.find(v => v.attrs.get("RESOLUTION")) ?? variants[0];
}

export async function saveHls(
  root: URL,
  first: Response,
  read: (url: URL) => Promise<Response>,
  write: (name: string, response: Response) => Promise<void>,
  options: {
    direct?: boolean;
    resume?: (digest: string, names: readonly string[]) => Promise<Set<string>>;
    onParts?: (completed: number, total: number) => void;
    retryWrite?: (error: unknown) => boolean;
  } = {},
): Promise<void> {
  const session = root.pathname.match(/^\/api\/media\/[a-zA-Z0-9_-]{1,128}\//)?.[0];
  const playlists = new Map<string, string>();
  const visiting = new Set<string>();
  const assets = new Map<string, string>();
  const manifests: string[] = [];
  let playlistCount = 0;

  function source(value: string, base: URL) {
    if (options.direct) {
      const url = directMediaURL(value, base);
      if (!url) throw new CacheReadError("清单包含无法直连的资源地址。");
      return url;
    }
    let url: URL | undefined;
    try { if (value && value.length <= 8192) url = new URL(value, root); } catch { /* reject below */ }
    if (!session || !url || !/^https?:$/.test(url.protocol) || url.origin !== root.origin ||
      (typeof location !== "undefined" && url.origin !== location.origin) ||
      url.username || url.password || url.search || url.hash || !url.pathname.startsWith(session) ||
      !/^[a-zA-Z0-9_-]{1,128}(?:\.[a-zA-Z0-9]{1,6})?$/.test(url.pathname.slice(session.length))) {
      throw new Error("HLS 资源超出当前播放会话。");
    }
    return url;
  }

  async function load(url: URL, initial?: Response) {
    const response = initial ?? await read(url);
    const invalidURL = options.direct ? response.url && !directMediaURL(response.url)
      : response.redirected || (response.url && response.url !== url.href);
    if (response.status !== 200 || !response.body || invalidURL || response.headers.has("Content-Range") ||
        /^(?:text\/html|application\/json)/i.test(response.headers.get("Content-Type") ?? "")) {
      await response.body?.cancel().catch(() => {});
      throw new Error("无法完整读取 HLS 资源，请刷新后重试。");
    }
    return response;
  }

  function asset(uri: string, base: URL) {
    const url = source(uri, base);
    const existing = assets.get(url.href);
    if (existing) return existing;
    if (assets.size >= maxAssets) throw new Error("HLS 分片过多。");
    const ext = url.pathname.match(/\.(aac|ac3|flac|m4a|m4s|mp3|mp4|ogg|opus|ts|vtt|wav|webm)$/i)?.[1] ?? "bin";
    const name = "part-" + (assets.size + 1) + "." + ext.toLowerCase();
    assets.set(url.href, name);
    return name;
  }

  function keyLine(line: string, base: URL) {
    const attrs = attributes(line);
    const method = attrs.get("METHOD");
    const uri = attrs.get("URI");
    if (method === "NONE" && !uri) return line;
    if (method !== "AES-128" || (attrs.get("KEYFORMAT") ?? "identity") !== "identity" || !uri) {
      throw new Error("此 HLS 加密格式不支持缓存。");
    }
    return attrs.withUri(asset(uri, base));
  }

  async function playlist(url: URL, initial?: Response): Promise<string> {
    const existing = playlists.get(url.href);
    if (existing) return existing;
    if (visiting.has(url.href) || visiting.size >= 5 || playlistCount >= maxPlaylists) {
      throw new Error("HLS 清单嵌套过多或包含循环。");
    }
    visiting.add(url.href);
    const index = playlistCount++;
    const name = index ? "list-" + index + ".m3u8" : "index.m3u8";
    const response = await load(url, initial);
    // Relative variants, keys and segments belong to the *final* manifest URL.
    const base = finalMediaURL(response, url);
    const lines = await playlistLines(response);
    const variant = selectVariant(lines);
    const output: string[] = [];
    if (variant) {
      for (const line of lines) {
        if (commonTag.test(line)) output.push(line);
        if (line.startsWith("#EXT-X-SESSION-KEY:")) output.push(keyLine(line, base));
        if (!line.startsWith("#EXT-X-MEDIA:")) continue;
        const attrs = attributes(line);
        const type = attrs.get("TYPE");
        if (!type || !attrs.get("GROUP-ID") || variant.attrs.get(type) !== attrs.get("GROUP-ID")) continue;
        const uri = attrs.get("URI");
        output.push(uri === undefined ? line : attrs.withUri(await playlist(source(uri, base))));
      }
      output.push(variant.line, await playlist(source(variant.uri, base)));
    } else {
      if (!lines.includes("#EXT-X-ENDLIST")) throw new Error("直播流无法缓存，请选择点播视频。");
      let segments = 0;
      for (const line of lines) {
        if (!line.startsWith("#")) {
          // Save a shared byte-range resource once, including its initialization bytes.
          output.push(asset(line, base));
          segments++;
        } else if (line.startsWith("#EXT-X-KEY:")) {
          output.push(keyLine(line, base));
        } else if (line.startsWith("#EXT-X-MAP:")) {
          const attrs = attributes(line);
          output.push(attrs.withUri(asset(attrs.get("URI") ?? "", base)));
        } else if (commonTag.test(line) || mediaTag.test(line)) {
          output.push(line);
        }
      }
      if (!segments) throw new Error("HLS 清单没有可缓存的分片。");
    }
    const contents = output.join("\n") + "\n";
    if (options.resume) manifests[index] = await digest(contents);
    await write(name, new Response(contents, { headers: { "Content-Type": playlistType } }));
    visiting.delete(url.href);
    playlists.set(url.href, name);
    return name;
  }

  await playlist(source(root.href, root), first);
  let retained: Set<string> | undefined;
  if (options.resume) {
    // Bind relative part numbers to all selected playlists and ordered resource
    // URLs. Relay filenames already hash the upstream URL across session IDs.
    const hashes = [...manifests];
    let batch: string[] = [];
    for (const href of assets.keys()) {
      batch.push(options.direct ? href : href.slice(href.lastIndexOf("/") + 1));
      if (batch.length === 256) {
        hashes.push(await digest(JSON.stringify(batch)));
        batch = [];
      }
    }
    if (batch.length) hashes.push(await digest(JSON.stringify(batch)));
    retained = await options.resume(await digest(JSON.stringify([!!options.direct, manifests.length, hashes])),
      [...assets.values()]);
  }
  const pending = assets.entries();
  let completed = retained?.size ?? 0;
  options.onParts?.(completed, assets.size);
  let failure: { cause: unknown } | undefined;
  async function worker() {
    try {
      for (const [href, name] of pending) {
        if (failure) break;
        if (retained?.has(name)) continue;
        for (let attempt = 0; ; attempt++) {
          try {
            const response = await load(new URL(href));
            if (failure) {
              await response.body?.cancel().catch(() => {});
              return;
            }
            await write(name, response);
            options.onParts?.(++completed, assets.size);
            break;
          } catch (error) {
            if (failure || attempt >= 1 || !options.retryWrite?.(error)) {
              if (!(error instanceof Error) || error.name === "QuotaExceededError" || error.name === "AbortError") throw error;
              const message = "第 " + name.split(/[-.]/)[1] + " 个分片下载失败，" + error.message;
              throw error instanceof CacheReadError ? new CacheReadError(message) : new Error(message);
            }
          }
        }
      }
    } catch (cause) {
      failure ??= { cause };
    }
  }
  // Wait for outstanding writes before the caller discards its staging area.
  await Promise.all(Array.from({ length: Math.min(4, assets.size) }, worker));
  if (failure) throw failure.cause;
}
