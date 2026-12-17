import { expect, test } from "bun:test";
import { castError, castStatus, createCastControl, type CastState } from "./cast";

const native = { source: "native", url: "https://media.example.test/clip.mp4", picker: true } as const;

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
