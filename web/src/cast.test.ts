import { expect, test } from "bun:test";
import { castAction, castError, castStatus, createCastControl, type CastState } from "./cast";
import { mirrorPlayback, type MediaItem, type SavedMedia } from "./library";

const native = { source: "native", url: "https://media.example.test/clip.mp4", picker: true } as const;

test("a cache click only offers choices, even without an external playback API", () => {
  for (const state of ["unavailable", "available"] as const) {
    expect(castAction(state, "off", true)).toBe("options");
    expect(castAction(state, "off", false)).toBe("picker");
    expect(castAction(state, "off", true, true)).toBe("relay");
    expect(castAction(state, "off", false, true)).toBe("expired");
    expect(castAction(state, "preparing", true)).toBe("cancel");
    expect(castAction(state, "ready", true)).toBe("picker");
  }
  for (const state of ["connected", "connecting"] as const) {
    expect(castAction(state, "off", true)).toBe("picker");
  }
});

const item: MediaItem = {
  key: "episode", kind: "vod", title: "样片", subtitle: "第一集",
  streams: [{ url: native.url }, { url: "https://media.example.test/other.m3u8", hls: true }],
};
const id = crypto.randomUUID();
const path = "/__kanah_cache/" + id + "/";
const saved = { id, item, browser: true, path: path + "media.mp4", hls: false } satisfies SavedMedia;

test("mirror mode pins the completed cache even if the episode is still streaming", () => {
  for (const entry of [saved, { ...saved, path: path + "index.m3u8", hls: true },
    { ...saved, browser: false, path: "/api/cache/" + id + "/media.mp4" }]) {
    const playback = mirrorPlayback(item, entry);
    expect(playback?.streams).toEqual([{ url: entry.path, hls: entry.hls }]);
    expect(playback?.key).toBe(item.key);
  }
  expect(item.streams[0].url).toBe(native.url);
});

test("mirror mode fails closed on an incomplete, mismatched or non-local cache", () => {
  expect(mirrorPlayback(item)).toBeUndefined();
  for (const changes of [{ path: undefined }, { item: { ...item, key: "other" } }, { path: native.url },
    { path: "/__kanah_cast/" + id + "/media.mp4" }, { path: path + "../media.mp4" },
    { path: path + "media.mp4?origin=foo" }, { hls: true }, { browser: false }, { id: crypto.randomUUID() }]) {
    expect(mirrorPlayback(item, { ...saved, ...changes })).toBeUndefined();
  }
});

test("offers a picker for network media without claiming that a receiver is connected", () => {
  expect(castStatus(native)).toEqual({ cast: "available" });
  expect(castStatus({ ...native, url: "https://example.test/api/media/abc/master.m3u8" }).cast).toBe("available");
  expect(castStatus({ ...native, picker: false }).reason).toContain("浏览器");
  expect(castStatus({ ...native, source: null }).reason).toContain("加载");
});

test("declines local relay URLs, blob URLs and hls.js sources without exposing URL parameters", () => {
  for (const host of ["localhost", "127.0.0.1", "127.1", "[::1]", "0.0.0.0"]) {
    const result = castStatus({ ...native, url: `http://${host}:5217/api/cache/private-id` });
    expect(result.cast).toBe("unavailable");
    expect(result.reason).toContain("本机");
    expect(result.reason).not.toContain("private-id");
  }
  expect(castStatus({ ...native, url: "blob:https://example.test/id" }).cast).toBe("unavailable");
  expect(castStatus({ ...native, source: "mse" }).reason).toContain("HLS");
});

test("reflects actual AirPlay and remote connection states and handles a source reset", () => {
  expect(castStatus({ ...native, remoteState: "connecting" }).cast).toBe("connecting");
  expect(castStatus({ ...native, remoteState: "connected" }).cast).toBe("connected");
  expect(castStatus({ ...native, remoteState: "disconnected" }).cast).toBe("available");
  expect(castStatus({ ...native, connectedViaAirPlay: true, remoteState: "disconnected" }).cast).toBe("connected");
  expect(castStatus({ ...native, source: null, connectedViaAirPlay: true }).cast).toBe("unavailable");
});

test("dismissing the picker is silent and device or compatibility failures are actionable", () => {
  expect(castError("AbortError")).toBe("");
  expect(castError("NotAllowedError")).toBe("");
  expect(castError("NotFoundError")).toContain("同一网络");
  expect(castError("NotSupportedError")).toContain("切换线路");
  expect(castError("InvalidAccessError")).toContain("点按");
});

test("opens the AirPlay picker during the click and removes listeners on teardown", async () => {
  const lifecycle = new AbortController();
  const updates: CastState[] = [];
  let opened = 0;
  const events = Object.assign(new EventTarget(), {
    src: native.url, webkitCurrentPlaybackTargetIsWireless: false,
    webkitShowPlaybackTargetPicker() { opened++; },
  });
  const control = createCastControl(events as unknown as HTMLVideoElement, lifecycle.signal, state => updates.push(state.cast));
  control.setSource("native");
  const pending = control.request();
  expect(opened).toBe(1);
  await pending;
  expect(updates.at(-1)).toBe("available");
  events.webkitCurrentPlaybackTargetIsWireless = true;
  events.dispatchEvent(new Event("webkitcurrentplaybacktargetiswirelesschanged"));
  expect(updates.at(-1)).toBe("connected");
  lifecycle.abort();
  events.webkitCurrentPlaybackTargetIsWireless = false;
  events.dispatchEvent(new Event("webkitcurrentplaybacktargetiswirelesschanged"));
  await control.request();
  expect(opened).toBe(1);
  expect(updates.at(-1)).toBe("connected");
});

test("a late Remote Playback rejection cannot report an error on a different source", async () => {
  const lifecycle = new AbortController();
  const messages: string[] = [];
  const picker = Promise.withResolvers<void>();
  let opened = 0;
  const remote = Object.assign(new EventTarget(), {
    state: "disconnected", prompt() { opened++; return picker.promise; },
  });
  const video = Object.assign(new EventTarget(), { src: native.url, remote });
  const control = createCastControl(video as unknown as HTMLVideoElement, lifecycle.signal, state => messages.push(state.castMessage));
  control.setSource("native");
  const pending = control.request();
  await control.request();
  expect(opened).toBe(1);
  control.setSource(null);
  picker.reject(new DOMException("", "NotFoundError"));
  await pending;
  expect(messages.every(message => message === "")).toBe(true);
  lifecycle.abort();
});
