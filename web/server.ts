import { fileURLToPath } from "node:url";
import page from "./index.html";
import { createCastBridge, type CastPeer } from "./server/cast-bridge";
import { createMediaCache } from "./server/media-cache";
import { handleSourceApi } from "./server/sources";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const offlineWorker = Bun.file(here("./offline.js"));
const drawable = {
  settings: "ic_search_settings",
  vod: "ic_search_tab_vod",
  music: "ic_search_tab_music",
  search: "ic_search",
  "film-result": "ic_search_films",
  "music-result": "ic_music",
} as const;

const iconImages = new Map(await Promise.all(Object.entries(drawable).map(async ([name, file]) => {
  const xml = await Bun.file(here("../app/src/main/res/drawable/" + file + ".xml")).text();
  const silhouette = [...xml.matchAll(/android:pathData="([A-Za-z0-9.,+\s-]+)"/g)]
    .map(([, path]) => '<path d="' + path + '" />').join("");
  if (!silhouette) throw new Error("Android 矢量图标无有效路径：" + file);
  return ["/icons/" + name + ".svg",
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' + silhouette + "</svg>"] as const;
})));

function serveIcon(path: string, method: string) {
  const body = iconImages.get(path);
  if (!body) return;
  if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  return new Response(method === "HEAD" ? null : body, {
    headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" },
  });
}

const roboto = here("./node_modules/@fontsource/roboto/");
const noto = here("./node_modules/@fontsource-variable/noto-sans-sc/");
const typeStyles = (await Promise.all([400, 500, 700].map(async weight =>
  (await Bun.file(roboto + "latin-" + weight + ".css").text()).replaceAll("./files/", "/fonts/"))))
  .concat((await Bun.file(noto + "index.css").text()).replaceAll("./files/", "/fonts/"))
  .join("\n");

function serveFont(path: string, method: string) {
  if (!["GET", "HEAD"].includes(method)) return;
  const headers = { "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" };
  if (path === "/fonts/styles.css") {
    return new Response(method === "HEAD" ? null : typeStyles, {
      headers: { ...headers, "Content-Type": "text/css; charset=utf-8" },
    });
  }
  const name = path.slice("/fonts/".length);
  const family = /^roboto-latin-(400|500|700)-normal\.woff2?$/.test(name) ? roboto
    : /^noto-sans-sc-[a-z0-9-]+-wght-normal\.woff2$/.test(name) ? noto : undefined;
  if (!family) return;
  const file = Bun.file(family + "files/" + name);
  return new Response(method === "HEAD" ? null : file, {
    headers: { ...headers, "Content-Type": name.endsWith("woff2") ? "font/woff2" : "font/woff" },
  });
}

const cache = createMediaCache({
  directory: Bun.env.KANAH_CACHE_DIR || here("./.media-cache/"),
  load: handleSourceApi,
});

function problem(status: number, error: string) {
  return Response.json({ error }, {
    status,
    headers: { "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin", "X-Content-Type-Options": "nosniff" },
  });
}

const publicOrigin = Bun.env.KANAH_PUBLIC_ORIGIN;
const publicUrl = publicOrigin ? new URL(publicOrigin) : undefined;
if (publicUrl && (publicUrl.protocol !== "https:" || publicUrl.origin !== publicOrigin)) {
  throw new Error("KANAH_PUBLIC_ORIGIN 需要是不含路径的 HTTPS 来源。");
}

const port = Number(Bun.env.KANAH_PORT || 5217);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("KANAH_PORT 需要是有效的端口号。");
const castBridge = createCastBridge();
const server = Bun.serve<CastPeer>({
  websocket: castBridge.websocket,
  hostname: publicUrl ? "0.0.0.0" : "127.0.0.1",
  port,
  maxRequestBodySize: 256 * 1024,
  idleTimeout: 30,
  routes: { "/": page },
  development: Bun.env.KANAH_DEV === "1",
  async fetch(request, server) {
    const pathname = new URL(request.url).pathname;
    if (publicOrigin && pathname.startsWith("/__kanah_cast/")) {
      return castBridge.handle(request, server, publicOrigin);
    }
    if (!pathname.startsWith("/api/")) {
      if (pathname === "/offline.js") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
        }
        return new Response(request.method === "HEAD" ? null : offlineWorker, { headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "no-cache",
          "Service-Worker-Allowed": "/",
          "Cross-Origin-Resource-Policy": "same-origin",
          "X-Content-Type-Options": "nosniff",
        } });
      }
      if (pathname.startsWith("/fonts/")) {
        const font = serveFont(pathname, request.method);
        if (font) return font;
      }
      return serveIcon(pathname, request.method) ?? new Response("未找到页面", { status: 404 });
    }
    const host = request.headers.get("host");
    const origin = request.headers.get("origin");
    const site = request.headers.get("sec-fetch-site");
    const validHost = publicUrl ? host === publicUrl.host :
      host === "127.0.0.1:" + server.port || host === "localhost:" + server.port;
    if (!validHost) return problem(421, "请通过配置的地址访问看啊。");
    if ((origin && origin !== (publicOrigin ?? "http://" + host)) || (site && site !== "same-origin" && site !== "none")) {
      return problem(403, "请从看啊页面发起请求。");
    }
    if (request.method === "POST" && request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return problem(415, "请求格式须为 JSON。");
    }
    if (pathname === "/api/capabilities" && request.method === "GET") {
      return Response.json({ mediaCache: !publicUrl, browserCache: !!publicUrl }, { headers: { "Cache-Control": "no-store" } });
    }
    if (publicUrl && (pathname === "/api/cache" || pathname.startsWith("/api/cache/"))) {
      return problem(404, "公网实例未提供共享媒体缓存。");
    }
    if (pathname === "/api/cache" && request.method === "POST") server.timeout(request, 0);
    return await cache(request) ?? await handleSourceApi(request) ?? problem(404, "未找到接口。");
  },
});

console.log("KanAh！Web · " + server.url);
