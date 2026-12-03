import { fileURLToPath } from "node:url";
import { SourceError } from "./upstream";

export const GD_API = "https://music-api.gdstudio.xyz/api.php";
export const GD_RESPONSE_LIMIT = 512 * 1024;
const MAX_ACTIVE_VIEWS = 8;
let activeViews = 0;

const windows1252 = new Map(Array.from(
  new TextDecoder("windows-1252").decode(Uint8Array.from({ length: 256 }, (_, byte) => byte)),
  (character, byte) => [character, byte] as const,
));

export function decodeGdDocument(text: string, charset: string): string {
  // WebKit can render charset-less JSON as Windows-1252 even when the body is UTF-8.
  if (charset !== "windows-1252") return text;
  const bytes = Uint8Array.from(text, character => {
    const byte = windows1252.get(character);
    if (byte === undefined) throw new SourceError("GD 音乐台返回了无效的字符编码", 502);
    return byte;
  });
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function useGdWebView(base: URL): boolean {
  return process.platform === "darwin" && typeof Bun.WebView === "function" && base.href === GD_API;
}

export async function readGdWebJson(url: URL, signal: AbortSignal, related: (URL | undefined)[] = []): Promise<unknown[]> {
  signal.throwIfAborted();
  if (activeViews >= MAX_ACTIVE_VIEWS) throw new SourceError("GD 音乐台请求繁忙，请稍后重试", 503);
  activeViews++;
  let view: Bun.WebView | undefined;
  const close = () => view?.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    // Use system WebKit for the public GD endpoint when running on macOS.
    view = new Bun.WebView({ backend: "webkit", dataStore: "ephemeral" });
    await view.navigate(url.href);
    signal.throwIfAborted();
    if (view.url !== url.href) throw new SourceError("GD 音乐台未返回 API 数据", 502);
    const rendered = await view.evaluate<{ text: string; charset: string } | null>(`(() => {
      if (document.contentType !== "application/json" && document.contentType !== "text/plain") return null;
      const text = document.body?.textContent;
      return text && text.length <= ${GD_RESPONSE_LIMIT} ? { text, charset: document.characterSet } : null;
    })()`);
    signal.throwIfAborted();
    const body = rendered && decodeGdDocument(rendered.text, rendered.charset);
    if (!body || Buffer.byteLength(body) > GD_RESPONSE_LIMIT) throw new SourceError("GD 音乐台未返回有效的 API 数据", 502);
    const primary: unknown = JSON.parse(body);
    // Retrieve optional metadata in the same public API session as the audio URL.
    const metadata = related.some(Boolean) ? await readRelatedJson(view, related) : [];
    signal.throwIfAborted();
    return [primary, ...metadata];
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof SourceError) throw error;
    throw new SourceError("无法读取 GD 音乐台的 API 数据，请稍后重试", 502);
  } finally {
    signal.removeEventListener("abort", close);
    if (!signal.aborted) close();
    activeViews--;
  }
}

async function readRelatedJson(view: Bun.WebView, urls: (URL | undefined)[]) {
  return view.evaluate<unknown[]>(`Promise.all(${JSON.stringify(urls.map(url => url?.href))}.map(async url => {
    if (!url) return null;
    try {
      const response = await fetch(url, {
        mode: "same-origin", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(6500),
      });
      const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (!response.ok || (type !== "application/json" && type !== "text/plain") || !response.body) {
        await response.body?.cancel();
        return null;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let total = 0;
      let text = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > ${GD_RESPONSE_LIMIT}) {
          await reader.cancel();
          return null;
        }
        text += decoder.decode(value, { stream: true });
      }
      return JSON.parse(text + decoder.decode());
    } catch {
      return null;
    }
  }))`).catch(() => []);
}

let activeLinuxViews = 0;

export async function readGdLinuxJson(url: URL, signal: AbortSignal, related: (URL | undefined)[]): Promise<unknown[]> {
  signal.throwIfAborted();
  if (activeLinuxViews >= 2) throw new SourceError("GD 音乐台请求繁忙，请稍后重试", 503);
  activeLinuxViews++;
  try {
    const runner = ["xvfb-run", "-a", "dbus-run-session", "--", "/usr/bin/python3",
      fileURLToPath(new URL("./gd-webkitgtk.py", import.meta.url))];
    const command = process.getuid?.() === 0 ? ["runuser", "-u", "nobody", "--", "env", "HOME=/tmp", ...runner] : runner;
    const worker = Bun.spawn(command, {
      detached: true,
      stdin: new Blob([JSON.stringify([url.href, ...related.map(address => address?.href ?? null)])]),
      stdout: "pipe",
      stderr: "ignore",
    });
    const abort = () => {
      try { process.kill(-worker.pid, "SIGTERM"); } catch { /* The worker already exited. */ }
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    try {
      const [body, code] = await Promise.all([new Response(worker.stdout).text(), worker.exited]);
      signal.throwIfAborted();
      if (code || Buffer.byteLength(body) > GD_RESPONSE_LIMIT * 4) {
        throw new SourceError("无法启动 GD 音乐台的容器浏览器，请稍后重试", 502);
      }
      const response = JSON.parse(body) as { error?: string; results?: unknown[] };
      if (response.error) throw new SourceError(response.error, 502);
      if (!Array.isArray(response.results)) throw new SourceError("GD 音乐台未返回有效的 API 数据", 502);
      return response.results;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof SourceError) throw error;
    throw new SourceError("无法读取 GD 音乐台的 API 数据，请稍后重试", 502);
  } finally {
    activeLinuxViews--;
  }
}
