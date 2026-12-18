import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";

const MAX_URL_LENGTH = 8_192;
const HEADER_TIMEOUT = 12_000;
const IDLE_TIMEOUT = 30_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const RESTRICTED_HEADERS = new Set([
  "accept-encoding", "connection", "content-length", "expect", "forwarded", "host",
  "keep-alive", "range", "te", "trailer", "transfer-encoding", "upgrade", "via",
]);

export class SourceError extends Error {
  constructor(message: string, readonly status = 400, readonly upstreamStatus?: number, readonly retryAfter?: string | null) {
    super(message);
  }
}

export function temporaryNetworkFailure(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code ?? "";
  return /^(?:EAI_AGAIN|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH)$/.test(code);
}

export function httpUrl(value: unknown, base?: URL): URL {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_URL_LENGTH) {
    throw new SourceError("请填写有效的 HTTP 或 HTTPS 地址");
  }

  let url: URL;
  try {
    url = new URL(value.trim(), base);
  } catch {
    throw new SourceError("请填写有效的 HTTP 或 HTTPS 地址");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.hash || url.href.length > MAX_URL_LENGTH) {
    throw new SourceError("请使用不含账号、密码或片段的 HTTP 或 HTTPS 地址");
  }
  return url;
}

export function sourceHeaders(value: unknown): Headers {
  if (value === undefined) return new Headers();
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SourceError("请求头须为 JSON 对象");
  }
  const entries = Object.entries(value);
  if (entries.length > 16) throw new SourceError("最多设置 16 个请求头");

  const headers = new Headers();
  for (const [name, content] of entries) {
    const lower = name.toLowerCase();
    const validName = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(name);
    if (!validName || RESTRICTED_HEADERS.has(lower) ||
        /^(?:proxy-|sec-|x-forwarded-)/.test(lower) || headers.has(name)) {
      throw new SourceError("请求头名称无效、重复或不受支持");
    }
    if (typeof content !== "string" || content.length > 4096 || /[^ -~]/.test(content)) {
      throw new SourceError("请求头值无效");
    }
    headers.set(name, content);
  }
  return headers;
}

type Payload = { headers: Headers; body: ReadableStream<Uint8Array> | null };

type Upstream = Payload & { url: URL; status: number };

type UpstreamOptions = {
  root?: URL;
  signal: AbortSignal;
  headers?: Headers;
  range?: string;
  ifRange?: string;
  method?: "GET" | "HEAD" | "POST";
  body?: string;
};

function publicAddress({ address, family }: LookupAddress): boolean {
  if (family === 6) {
    // Only global unicast, excluding transition and documentation ranges.
    const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    return /^[23][\da-f]{3}:/.test(canonical) &&
      !/^(?:2001:(?:0:|:|db8:)|2002:|3fff:)/.test(canonical);
  }
  const [first = 0, second = 0, third = 0] = address.split(".").map(Number);
  return (first > 0 && first < 224) &&
    ![10, 127].includes(first) &&
    !(first === 100 && second >= 64 && second <= 127) &&
    !(first === 169 && second === 254) &&
    !(first === 172 && second >= 16 && second <= 31) &&
    !(first === 192 && (second === 168 || second === 0 && [0, 2].includes(third))) &&
    !(first === 198 && ([18, 19].includes(second) || second === 51 && third === 100)) &&
    !(first === 203 && second === 0 && third === 113);
}

function hasProxyDnsPair(url: URL, addresses: LookupAddress[]): boolean {
  // A paired fake-IP answer is an outbound route from the system resolver. Require
  // HTTPS so the connection still authenticates the original DNS name.
  if (url.protocol !== "https:" || !url.hostname.includes(".") ||
      !addresses.some(({ family }) => family === 4) || !addresses.some(({ family }) => family === 6)) {
    return false;
  }
  return addresses.every(({ address, family }) => family === 4 ? address.startsWith("198.18.") :
    family === 6 && /^fdfe:dcba:9876:(?:0:|:)/i.test(address));
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function resolvePublicDns(hostname: string, signal: AbortSignal): Promise<LookupAddress[]> {
  const answers = await Promise.allSettled(["A", "AAAA"].map(async type => {
    const url = new URL("https://1.1.1.1/dns-query");
    url.search = new URLSearchParams({ name: hostname, type }).toString();
    const response = await fetch(url, {
      headers: { Accept: "application/dns-json" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
    });
    if (!response.ok) return [];
    const data = await response.json() as { Answer?: { data: string }[] };
    return (data.Answer ?? []).flatMap(({ data: address }) => {
      const family = isIP(address);
      return family ? [{ address, family }] : [];
    });
  }));
  signal.throwIfAborted();
  return answers.flatMap(result => result.status === "fulfilled" ? result.value : []);
}

async function resolveTarget(url: URL, root: URL, signal: AbortSignal): Promise<LookupAddress[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  let addresses = family ? [{ address: hostname, family }] :
    await withAbort(lookup(hostname, { all: true }), signal);
  if (Bun.env.KANAH_PUBLIC_ORIGIN) {
    // The Mac hosting network can return proxy fake IPs to the container resolver.
    // Resolve independently rather than letting those addresses bypass the public-IP check.
    if (!family && addresses.length && addresses.every(({ address, family }) =>
      family === 4 ? address.startsWith("198.18.") : /^fdfe:dcba:9876:/i.test(address))) addresses = await resolvePublicDns(hostname, signal);
    if (!addresses.length || !addresses.every(publicAddress)) {
      throw new SourceError("公网实例只允许访问公网媒体来源。", 403);
    }
    return addresses;
  }
  if (!addresses.length || (root.origin !== url.origin &&
      !addresses.every(publicAddress) && !hasProxyDnsPair(url, addresses))) {
    throw new SourceError("来源引用了另一处内网地址，请直接添加该来源", 502);
  }
  return addresses;
}

async function openUpstream(
  url: URL,
  root: URL,
  headers: Headers,
  method: NonNullable<UpstreamOptions["method"]>,
  body: string | undefined,
  signal: AbortSignal,
): Promise<Upstream> {
  const connect = new AbortController();
  const deadline = setTimeout(() => connect.abort(), HEADER_TIMEOUT);
  const requestSignal = AbortSignal.any([signal, connect.signal]);
  try {
    // Pin the HTTP client's resolver to the addresses that were checked above.
    const addresses = await resolveTarget(url, root, requestSignal);
    const request = url.protocol === "https:" ? requestHttps : requestHttp;
    return await new Promise((resolve, reject) => {
      const upstream = request(url, {
        agent: false,
        rejectUnauthorized: true,
        method,
        signal: requestSignal,
        headers: Object.fromEntries(headers),
        lookup(_name, options, callback) {
          if (options.all) callback(null, addresses);
          else callback(null, addresses[0]!.address, addresses[0]!.family);
        },
      }, response => {
        const responseHeaders = new Headers();
        for (let index = 0; index + 1 < response.rawHeaders.length; index += 2) {
          responseHeaders.append(response.rawHeaders[index]!, response.rawHeaders[index + 1]!);
        }
        resolve({
          headers: responseHeaders,
          body: Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>,
          status: response.statusCode ?? 502,
          url,
        });
      });
      upstream.on("error", reject);
      upstream.setTimeout(IDLE_TIMEOUT, () => upstream.destroy(new Error("upstream idle")));
      upstream.end(body);
    });
  } catch (error) {
    if (error instanceof SourceError) throw error;
    if (signal.aborted) throw signal.reason;
    if (connect.signal.aborted) throw new SourceError("来源连接超时，请稍后重试", 504);
    throw new SourceError("无法连接来源，请检查地址和网络", 502, temporaryNetworkFailure(error) ? 502 : undefined);
  } finally {
    clearTimeout(deadline);
  }
}

export async function upstreamRequest(url: URL, options: UpstreamOptions): Promise<Upstream> {
  const root = options.root ?? url;
  const headers = new Headers(options.headers);
  headers.set("Accept-Encoding", "identity");
  if (options.range) headers.set("Range", options.range);
  if (options.ifRange) headers.set("If-Range", options.ifRange);
  let method = options.method ?? "GET";
  let body = options.body;
  let scoped = root.origin === url.origin;

  for (let step = 0; step < 6; step++) {
    if (!scoped) {
      for (const name of [...headers.keys()]) {
        if (!["user-agent", "accept", "accept-encoding", "range", "if-range"].includes(name)) {
          headers.delete(name);
        }
      }
    }
    const result = await openUpstream(url, root, headers, method, body, options.signal);
    if (!REDIRECTS.has(result.status)) return result;
    await result.body?.cancel().catch(() => {});
    const location = result.headers.get("location");
    if (!location) throw new SourceError("来源未提供有效的重定向地址", 502);
    const next = httpUrl(location, url);
    const sameOrigin = next.origin === url.origin;
    if (method === "POST") {
      if (result.status === 307 || result.status === 308) {
        if (!sameOrigin) throw new SourceError("来源尝试跨站转发扩展参数", 502);
      } else {
        method = "GET";
        body = undefined;
        headers.delete("Content-Type");
      }
    }
    scoped = scoped && sameOrigin;
    url = next;
  }
  throw new SourceError("来源重定向次数过多", 502);
}

export function requireSuccess(result: Upstream): void {
  if (result.status >= 200 && result.status < 300) return;
  void result.body?.cancel().catch(() => {});
  throw new SourceError(`来源返回 HTTP ${result.status}，请检查来源后重试`, 502,
    result.status, result.headers.get("Retry-After"));
}

export function decodedBody(payload: Payload, status = 502): ReadableStream<Uint8Array> | null {
  const encoding = payload.headers.get("content-encoding")?.toLowerCase();
  if (!payload.body || !encoding || encoding === "identity") return payload.body;
  if (!["br", "gzip", "deflate"].includes(encoding)) {
    void payload.body.cancel().catch(() => {});
    throw new SourceError("来源响应采用了不支持的压缩格式", status);
  }

  // Bun supports Brotli and byte chunks in addition to the standard DOM types.
  const format = (encoding === "br" ? "brotli" : encoding) as CompressionFormat;
  const decoder = new DecompressionStream(format) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;
  return payload.body.pipeThrough(decoder);
}

export async function boundedText(payload: Payload, maximumBytes: number, signal: AbortSignal, status = 502): Promise<string> {
  if (Number(payload.headers.get("content-length")) > maximumBytes) {
    void payload.body?.cancel().catch(() => {});
    throw new SourceError("响应超过容量限制", status);
  }
  const stream = decodedBody(payload, status);
  if (!stream) return "";
  const charset = payload.headers.get("content-type")?.match(/;\s*charset\s*=\s*"?([\w-]+)/i)?.[1];
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset || "utf-8");
  } catch {
    decoder = new TextDecoder();
  }
  const reader = stream.getReader();
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await withAbort(reader.read(), signal);
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maximumBytes) throw new SourceError("响应超过容量限制", status);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
