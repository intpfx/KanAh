import { afterAll, beforeAll, expect, test } from "bun:test";
import { retryHeader, retryStatus } from "../shared/cache-response";
import { handleSourceApi } from "./sources";

let fixture: ReturnType<typeof Bun.serve>;
let otherOrigin: ReturnType<typeof Bun.serve>;
let callsToOtherOrigin = 0;
const vodRequests: { url: URL; method: string; body: string; authorization: string | null }[] = [];

const episode = {
  vod_id: 42,
  vod_name: "海 &amp; 山",
  vod_pic: "/posters/42.jpg",
  vod_content: "<p>山影</p><script>ignored()</script><p>与潮汐</p>",
  vod_year: 2026,
  vod_remarks: "全2集",
  vod_play_from: "线路 m3u8$$$MP4",
  vod_play_url: "第 1 集$../hls/master#第 2 集$/hls/episode.m3u8$$$正片$./video.mp4",
};

beforeAll(() => {
  otherOrigin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      callsToOtherOrigin++;
      return new Response("unexpected request");
    },
  });
  fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      switch (url.pathname) {
        case "/overloaded":
          return new Response(null, { status: 429, headers: { "Retry-After": "3" } });
        case "/temporary":
          return new Response(null, { status: 503, headers: { "Retry-After": "not a date" } });
        case "/refused":
          return new Response(null, { status: 403, headers: { "Retry-After": "2", [retryHeader]: "502" } });
        case "/region-denied.m3u8":
          return new Response("<h1>403 Forbidden</h1>The region has been denied.", { status: 403 });
        case "/cms/api":
          vodRequests.push({
            url, method: request.method, body: await request.text(), authorization: request.headers.get("authorization"),
          });
          return Response.json({
            code: 1,
            class: [{ type_id: 7, type_name: "纪录片" }],
            list: [episode],
            pagecount: 3,
          });
        case "/gd":
          switch (url.searchParams.get("types")) {
            case "search": {
              if (url.searchParams.get("name") === "验证提示") {
                return new Response("<html>Check origin</html>", {
                  status: 403,
                  headers: { "Content-Type": "text/html", "cf-mitigated": "challenge" },
                });
              }
              const matched = url.searchParams.get("name") === "歌曲" && url.searchParams.get("source") === "netease";
              return Response.json(matched ? [{ id: "19", name: "歌曲", artist: ["甲", "乙"], pic_id: "cover", lyric_id: "lyrics" }] : []);
            }
            case "url": return Response.json({ url: new URL("/song.mp3", url) });
            case "lyric": return Response.json({ lyric: "[00:01.00]歌词", tlyric: "[00:01.00]Lyrics" });
            case "pic": return new Response(null, { status: 404 });
          }
          break;
        case "/hls/master":
          if (request.headers.get("cookie") !== "fixture=1") return new Response(null, { status: 403 });
          return new Response([
            "#EXTM3U",
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="原声",URI="alternate"',
            "#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO=\"a\"",
            "variant",
          ].join("\n"), { headers: { "Content-Type": "application/vnd.apple.mpegurl" } });
        case "/hls/variant":
          if (url.searchParams.get("_HLS_msn") !== "1") return new Response(null, { status: 400 });
          return new Response([
            "#EXTM3U",
            '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
            '#EXT-X-MAP:URI="init.mp4"',
            "#EXTINF:5,",
            "segment.ts",
            "#EXT-X-ENDLIST",
          ].join("\n"));
        case "/hls/segment.ts":
          if (request.headers.get("cookie") !== "fixture=1") return new Response(null, { status: 403 });
          if (request.headers.get("range") === "bytes=1-2") {
            return new Response("BC", { status: 206, headers: { "Content-Range": "bytes 1-2/5", "Content-Length": "2" } });
          }
          return new Response("ABCDE");
        case "/redirect-lan":
          return Response.redirect(new URL("/other", otherOrigin.url), 302);
        case "/not-video.mp4":
          return new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
      }
      return new Response(null, { status: 404 });
    },
  });
});

afterAll(() => {
  fixture.stop(true);
  otherOrigin.stop(true);
});

async function call(path: string, init?: RequestInit): Promise<Response> {
  const response = await handleSourceApi(new Request(new URL(path, "http://localhost:9000"), init));
  if (!response) throw new Error(`unhandled path: ${path}`);
  return response;
}

async function post(path: string, body: unknown): Promise<Response> {
  return call(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

const target = (path: string) => new URL(path, fixture.url).href;

test("MacCMS preserves catalog queries and decodes relative, stable lines and episodes", async () => {
  const source = {
    url: target("/cms/api?key=retained&t=stale&ids=stale"),
    headers: { Authorization: "Bearer fixture" },
    ext: "custom",
  };
  const results = await post("/api/vod/catalog", { source, query: "海", page: 2 });
  expect(results.status).toBe(200);
  const body = await results.json();
  expect(body).toMatchObject({
    items: [{ id: "42", title: "海 & 山", poster: target("/posters/42.jpg"), description: "山影 与潮汐" }],
    categories: [{ id: "7", name: "纪录片" }],
    hasMore: true,
  });
  const lastRequest = vodRequests.at(-1)!;
  expect(Object.fromEntries(lastRequest.url.searchParams)).toEqual({
    key: "retained", wd: "海", quick: "false", extend: "custom", pg: "2",
  });
  expect(lastRequest.authorization).toBe("Bearer fixture");

  const detail = await post("/api/vod/detail", { source: { ...source, ext: "长".repeat(1010) }, id: "42" });
  expect(detail.status).toBe(200);
  const { lines } = await detail.json();
  expect(lines).toMatchObject([
    { label: "线路 m3u8", episodes: [
      { label: "第 1 集", url: target("/hls/master"), hls: true },
      { label: "第 2 集", url: target("/hls/episode.m3u8"), hls: true },
    ] },
    { label: "MP4", episodes: [{ label: "正片", url: target("/cms/video.mp4"), hls: false }] },
  ]);
  const detailRequest = vodRequests.at(-1)!;
  expect(detailRequest.method).toBe("POST");
  expect(new URLSearchParams(detailRequest.body).get("extend")).toBe("长".repeat(1010));
  expect(new URLSearchParams(detailRequest.body).get("ids")).toBe("42");
  const repeated = await post("/api/vod/detail", { source, id: "42" });
  expect((await repeated.json()).lines).toEqual(lines);
});

test("GD-compatible music search and track resolution tolerate an optional artwork failure", async () => {
  const previous = Bun.env.KANAH_MUSIC_API;
  try {
    Bun.env.KANAH_MUSIC_API = target("/gd");
    const search = await post("/api/music/search", { query: "歌曲" });
    expect(search.status).toBe(200);
    expect(await search.json()).toEqual({
      tracks: [{ id: "19", title: "歌曲", artist: "甲 / 乙", album: "", coverId: "cover", lyricId: "lyrics" }],
      hasMore: false,
    });
    const track = await post("/api/music/track", { id: "19", coverId: "cover", lyricId: "lyrics" });
    expect(track.status).toBe(200);
    expect(await track.json()).toEqual({
      url: target("/song.mp3"), cover: "", lyric: "[00:01.00]歌词", translation: "[00:01.00]Lyrics",
    });
    const challenged = await post("/api/music/search", { query: "验证提示" });
    expect(challenged.status).toBe(502);
    expect(await challenged.json()).toEqual({ error: "GD 音乐台的 API 要求网站验证（HTTP 403）" });
  } finally {
    if (previous === undefined) delete Bun.env.KANAH_MUSIC_API;
    else Bun.env.KANAH_MUSIC_API = previous;
  }
});

test("relay rewrites HLS variants, alternate tracks, keys, maps, segments and forwards byte ranges", async () => {
  const registered = await post("/api/media", { url: target("/hls/master"), headers: { Cookie: "fixture=1" }, hls: true });
  const { path } = await registered.json();
  expect(path).toMatch(/^\/api\/media\//);
  expect(path).not.toContain("127.0.0.1");
  const master = await call(path);
  expect(master.headers.get("Content-Type")).toBe("application/vnd.apple.mpegurl");
  const masterText = await master.text();
  expect(masterText).toMatch(/URI="\/api\/media\/[^"]+\.m3u8"/);

  const variant = masterText.split("\n").at(-1)!;
  expect(variant).toMatch(/\.m3u8$/);
  const variantResponse = await call(`${variant}?_HLS_msn=1`);
  expect(variantResponse.status).toBe(200);
  const media = await variantResponse.text();
  expect(media).toMatch(/#EXT-X-KEY:METHOD=AES-128,URI="\/api\/media\//);
  expect(media).toMatch(/#EXT-X-MAP:URI="\/api\/media\/[^"]+\.mp4"/);

  const segment = media.split("\n").find(line => line.endsWith(".ts"))!;
  const partial = await call(segment, { headers: { Range: "bytes=1-2" } });
  expect(partial.status).toBe(206);
  expect(partial.headers.get("Content-Range")).toBe("bytes 1-2/5");
  expect(partial.headers.get("Content-Type")).toBe("video/mp2t");
  expect(await partial.text()).toBe("BC");
  expect((await call(path, { method: "HEAD" })).headers.get("Content-Type")).toBe("application/vnd.apple.mpegurl");
});

test("relay drops active response types and rejects automatic redirects to another private origin", async () => {
  const invalid = await post("/api/media", { url: "file:///any" });
  expect(invalid.status).toBe(400);
  const registration = await post("/api/media", { url: target("/redirect-lan"), headers: { Cookie: "fixture=1" } });
  const blocked = await call((await registration.json()).path);
  expect(blocked.status).toBe(502);
  expect(callsToOtherOrigin).toBe(0);

  const activeContent = await post("/api/media", { url: target("/not-video.mp4") });
  const response = await call((await activeContent.json()).path);
  expect(response.headers.get("Content-Type")).toBe("video/mp4");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Content-Security-Policy")).toContain("sandbox");
});


test("relay identifies an upstream playback region restriction", async () => {
  const registration = await post("/api/media", { url: target("/region-denied.m3u8"), hls: true });
  const response = await call((await registration.json()).path);
  expect(response.status).toBe(502);
  expect(retryStatus(response)).toBeUndefined();
  expect(await response.json()).toEqual({ error: "视频来源限制了当前服务器所在地区，请切换可用的影视来源。" });
});

test("relay marks temporary failures without retrying refusals or forwarding uncontrolled headers", async () => {
  for (const [name, status, after] of [["overloaded", 429, "3"], ["temporary", 503, null],
    ["refused", 403, null], ["missing", 404, null]] as const) {
    const registration = await post("/api/media", { url: target("/" + name) });
    const response = await call((await registration.json()).path);
    expect(response.status).toBe(502);
    expect(retryStatus(response)).toBe(status === 403 || status === 404 ? undefined : status);
    expect(response.headers.get("Retry-After")).toBe(after);
    expect((await response.json()).error).toContain("HTTP " + status);
  }
});

test("a reset before the relay receives headers is marked as a transient 502", async () => {
  const reset = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(_request, server) { void server.stop(true); return new Response(); },
  });
  try {
    const registration = await post("/api/media", { url: reset.url.href });
    const response = await call((await registration.json()).path);
    expect(response.status).toBe(502);
    expect(retryStatus(response)).toBe(502);
  } finally { await reset.stop(true); }
});

test("catalog and retry-time detail distinguish temporary upstream failures from refusals", async () => {
  for (const endpoint of ["/api/vod/catalog", "/api/vod/detail"]) {
    for (const [path, status] of [["temporary", 503], ["refused", undefined]] as const) {
      const response = await post(endpoint, { source: { url: target("/" + path) }, id: "test", landing: true });
      expect(response.status).toBe(502);
      expect(retryStatus(response)).toBe(status);
    }
  }
});
