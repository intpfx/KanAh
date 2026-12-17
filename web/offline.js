// Classic service worker. No API responses, source URLs or third-party requests enter the app shell.
const shellName = "kanah-shell-v1";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const mediaPath = /^\/__kanah_cache\/([^/]+)\/((?:index|list-\d+)\.m3u8|(?:part-\d+|media)\.[a-z0-9]{1,8})$/;
const types = {
  aac: "audio/aac", ac3: "audio/ac3", ec3: "audio/eac3", flac: "audio/flac", m3u8: "application/vnd.apple.mpegurl",
  m4a: "audio/mp4", m4s: "video/iso.segment", mp3: "audio/mpeg", mp4: "video/mp4", ogg: "audio/ogg",
  ogv: "video/ogg", opus: "audio/ogg", ts: "video/mp2t", ttml: "application/ttml+xml", vtt: "text/vtt",
  wav: "audio/wav", webm: "video/webm",
};

function contentType(name, supplied) {
  const ext = name.split(".").pop();
  if (ext === "m3u8") return types.m3u8;
  if (typeof supplied === "string" && /^(?:audio|video)\/[\w.+-]+$/i.test(supplied)) return supplied;
  return Object.hasOwn(types, ext) ? types[ext] : "application/octet-stream";
}

// Inclusive byte offsets. Multipart responses aren't needed by either media engine.
function byteRange(value, size) {
  if (value === null) return [0, size - 1];
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? [start, end] : null;
}

function mediaResponse(request, size, type, body) {
  const headers = new Headers({
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  });
  const range = request.headers.get("Range");
  const offsets = byteRange(range, size);
  if (!offsets) {
    headers.set("Content-Range", "bytes */" + size);
    return new Response(null, { status: 416, headers });
  }
  const [start, end] = offsets;
  headers.set("Content-Length", String(end - start + 1));
  if (range) headers.set("Content-Range", "bytes " + start + "-" + end + "/" + size);
  return new Response(request.method === "HEAD" ? null : body(start, end), { status: range ? 206 : 200, headers });
}

function readBlocks(read, meta, cursor, end) {
  return new ReadableStream({
    async pull(controller) {
      const index = Math.floor(cursor / meta.chunkSize);
      const start = index * meta.chunkSize;
      const response = await read("bytes-" + index);
      const bytes = response && new Uint8Array(await response.arrayBuffer());
      if (!bytes || bytes.length !== Math.min(meta.chunkSize, meta.size - start)) {
        throw new Error("缓存分块缺失或不完整");
      }
      const part = bytes.subarray(cursor - start, end + 1 - start);
      cursor += part.length;
      controller.enqueue(part);
      if (cursor > end) controller.close();
    },
  }, { highWaterMark: 0 });
}

async function cachedMedia(request, storage, origin, url = new URL(request.url)) {
  const match = mediaPath.exec(url.pathname);
  const missing = () => new Response(null, { status: 404 });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  if (!match || !uuid.test(match[1]) || url.origin !== origin || url.search || !["", "video", "audio", "track"].includes(request.destination) ||
      ![null, origin].includes(request.headers.get("Origin")) ||
      ![null, "same-origin", "none"].includes(request.headers.get("Sec-Fetch-Site"))) return missing();

  const [, id, name] = match;
  const read = file => storage.match(new URL(file, url).href, { cacheName: "kanah-media-v1-" + id });
  const marker = await read("complete.json");
  const info = marker && await marker.json();
  if (info?.id !== id || !Number.isSafeInteger(info.size) || info.size <= 0) return missing();
  const direct = name.startsWith("media.");
  const root = direct ? name : "index.m3u8";
  if (info.hls !== !direct || info.path !== "/__kanah_cache/" + id + "/" + root) return missing();
  const file = await read(name);
  if (!file) return missing();
  if (direct) {
    const meta = await file.json();
    if (meta.size !== info.size || !Number.isSafeInteger(meta.chunkSize) || meta.chunkSize <= 0) return missing();
    return mediaResponse(request, meta.size, contentType(name, meta.type),
      (start, end) => readBlocks(read, meta, start, end));
  }
  const type = contentType(name, file.headers.get("Content-Type"));
  const size = Number(file.headers.get("Content-Length"));
  if (Number.isSafeInteger(size) && size > 0 && !request.headers.has("Range")) {
    return mediaResponse(request, size, type, () => file.body);
  }
  const blob = await file.blob();
  return blob.size ? mediaResponse(request, blob.size, type, (start, end) => blob.slice(start, end + 1)) : missing();
}

// A sender playing the same relative playlist as its receiver can read its own
// bytes locally. A receiver, another tab or a restarted worker uses the bridge.
const casts = new Map();
function bindCast(client, data, now) {
  if (!client || data?.type !== "kanah-cast" || typeof data.token !== "string" || !uuid.test(data.token)) return;
  for (const [token, row] of casts) if (row.expires <= now) casts.delete(token);
  const old = casts.get(data.token);
  if (old && old.client !== client) return;
  if (data.id === null) return casts.delete(data.token);
  if (typeof data.id !== "string" || !uuid.test(data.id)) return;
  if (!old && casts.size >= 16) casts.delete(casts.keys().next().value);
  casts.set(data.token, { client, id: data.id, expires: now + 6 * 3600_000 });
}

function localCastPath(client, path, now) {
  const match = /^\/__kanah_cast\/([^/]+)\/([^/]+)$/.exec(path);
  if (!match) return;
  const row = casts.get(match[1]);
  if (row && row.client === client && row.expires > now) return "/__kanah_cache/" + row.id + "/" + match[2];
}

// Bun.serve uses chunk-* names, while bun build uses index-*, hls-* and announce-*.
const bundle = /^\/(?:chunk|index|hls|announce)-[\w-]+\.(?:js|css)$/;
const optional = /^\/(?:icons\/[\w-]+\.svg|fonts\/(?:styles\.css|[\w-]+\.woff2?)|kanah_tv_logo-[\w-]+\.png)$/;
function dependencies(text, html) {
  const pattern = html ? /<(?:link|script)\s[^>]*?(?:href|src)=["']([^"']+)["']/gi
    : /(?:\bimport\s*\(?\s*|\bfrom\s*)["']([^"']+)["']/g;
  const paths = [];
  for (const [, ref] of text.matchAll(pattern)) {
    const path = ref.replace(/^\.\//, "/");
    if (bundle.test(path)) paths.push(path);
  }
  return paths;
}

// Publish the new HTML last, so an interrupted update leaves the old shell usable.
async function storeShell(page) {
  if (page.status !== 200 || page.redirected || !page.headers.get("Content-Type")?.startsWith("text/html")) return;
  const cache = await caches.open(shellName);
  const files = new Set(dependencies(await page.clone().text(), true));
  if (![...files].some(path => path.endsWith(".js"))) return;
  for (const path of files) {
    let response = await cache.match(path);
    if (!response) {
      response = await fetch(path, { cache: "force-cache", redirect: "error" });
      if (response.status !== 200) throw new Error("无法缓存播放器组件");
      await cache.put(path, response.clone());
    }
    if (path.endsWith(".js")) {
      for (const child of dependencies(await response.text(), false)) files.add(child);
    }
  }
  await cache.put("/", page);
}

function networkFirst(event, path) {
  const network = fetch(event.request);
  if (path === "/" || optional.test(path)) {
    event.waitUntil(network.then(async response => {
      if (response.status !== 200 || response.redirected) return;
      if (path === "/") return storeShell(response.clone());
      const copy = response.clone();
      await (await caches.open(shellName)).put(path, copy);
    }).catch(() => {}));
  }
  event.respondWith(network.then(async response => {
    if (response.status < 500) return response;
    return await caches.match(path, { cacheName: shellName }) ?? response;
  }, async () => await caches.match(path, { cacheName: shellName }) ?? Response.error()));
}

if (typeof self !== "undefined" && self.clients) {
  self.addEventListener("install", event => {
    event.waitUntil(fetch("/", { cache: "no-cache", redirect: "error" }).then(storeShell).then(() => self.skipWaiting()));
  });
  self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
  self.addEventListener("message", event => {
    if (event.origin === self.location.origin && event.source?.type === "window") {
      if (event.data?.type === "kanah-claim") event.waitUntil(self.clients.claim());
      else bindCast(event.source.id, event.data, Date.now());
    }
  });
  self.addEventListener("fetch", event => {
    const request = event.request;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    if (url.pathname.startsWith("/__kanah_cast/")) {
      const path = localCastPath(event.clientId, url.pathname, Date.now());
      if (!path) return;
      url.pathname = path;
    }
    if (url.pathname.startsWith("/__kanah_cache/")) {
      event.respondWith(cachedMedia(request, caches, self.location.origin, url).catch(() => new Response(null, { status: 404 })));
    } else if (request.method === "GET" && !url.search &&
      (url.pathname === "/" || bundle.test(url.pathname) || optional.test(url.pathname))) {
      networkFirst(event, url.pathname);
    }
  });
}

if (typeof module !== "undefined") module.exports = { cachedMedia, dependencies, bindCast, localCastPath };
