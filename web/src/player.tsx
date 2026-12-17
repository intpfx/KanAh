import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import type Hls from "hls.js";
import { createCastControl, type CastState } from "./cast";
import { httpUrl } from "./content";
import { playbackPath, readLocal, savePreference, type MediaItem } from "./library";

export interface PlayerState {
  phase: "loading" | "ready" | "playing" | "buffering" | "error";
  position: number;
  duration: number;
  mutedStart: boolean;
  error: string;
  cast: CastState;
  castMessage: string;
}

export const initialPlayerState: PlayerState = {
  phase: "loading", position: 0, duration: 0, mutedStart: false, error: "",
  cast: "unavailable", castMessage: "",
};

export interface PlayerHandle {
  cast: () => void;
  toggle: () => void;
  retry: () => void;
  seek: (seconds: number) => void;
  step: (seconds: number) => { position: number; duration: number } | undefined;
}

export interface Frame {
  image: string;
  time: number;
}

export function savedFrame(key: string) {
  return readLocal<Record<string, Frame>>("frames", {})[key]?.image;
}

function storeFrame(key: string, video: HTMLVideoElement) {
  if (video.readyState < 2 || !video.videoWidth || !Number.isFinite(video.currentTime)) return;
  const canvas = document.createElement("canvas");
  canvas.width = Math.min(640, video.videoWidth);
  canvas.height = Math.max(1, Math.round(canvas.width * video.videoHeight / video.videoWidth));
  try {
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let bright = 0;
    let samples = 0;
    for (let i = 0; i < pixels.length; i += 4 * 127) {
      if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) > 23) bright++;
      samples++;
    }
    if (bright < samples * 0.04) return;
    const image = canvas.toDataURL("image/jpeg", 0.7);
    const frames = readLocal<Record<string, Frame>>("frames", {});
    frames[key] = { image, time: Date.now() };
    savePreference("frames", Object.fromEntries(Object.entries(frames).sort((a, b) => b[1].time - a[1].time).slice(0, 8)));
  } catch {
    // A frame can be absent when the decoder cannot supply an origin-clean bitmap.
  }
}

interface PlayerProps {
  item: MediaItem;
  startAt?: number;
  autoPlay?: boolean;
  handle: Ref<PlayerHandle>;
  onState: (state: PlayerState) => void;
  onPosition?: (position: number, duration: number, finished: boolean) => void;
  onEnded?: () => void;
  onVideoFrame?: (video: HTMLVideoElement) => void;
}

export function Player(props: PlayerProps) {
  const { item, startAt = 0, autoPlay = false, handle } = props;
  const element = useRef<HTMLMediaElement>(null);
  const callbacks = useRef(props);
  const control = useRef<PlayerHandle | null>(null);
  callbacks.current = props;

  useImperativeHandle(handle, () => ({
    cast: () => control.current?.cast(),
    toggle: () => control.current?.toggle(),
    retry: () => control.current?.retry(),
    seek: seconds => control.current?.seek(seconds),
    step: seconds => control.current?.step(seconds),
  }), []);

  useEffect(() => {
    const media = element.current!;
    const video = media instanceof HTMLVideoElement ? media : undefined;
    const lifecycle = new AbortController();
    const originalVolume = readLocal("volume", 0.8);
    let controller: AbortController | undefined;
    let serial = 0;
    let state = { ...initialPlayerState, position: startAt };
    let hls: Hls | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let loaded = false;
    let started = false;
    let finished = false;
    let lastWrite = -Infinity;
    let frameReported = false;
    let wantPlay = autoPlay;
    let resumeAt = startAt;
    let attemptedMuted = false;
    let pendingPlay = false;
    let ready = false;

    function send(update: Partial<PlayerState>) {
      if (lifecycle.signal.aborted) return;
      state = { ...state, ...update };
      callbacks.current.onState(state);
    }

    const cast = video && createCastControl(video, lifecycle.signal, send);
    const originalRemoteDisabled = video?.disableRemotePlayback;

    function progress(saveImage = false) {
      if (!started || !Number.isFinite(media.duration) || media.duration <= 0) return;
      callbacks.current.onPosition?.(media.currentTime, media.duration, finished);
      if (saveImage && video && item.kind === "vod") storeFrame(item.key, video);
    }

    function timing() {
      const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
      send({ position: media.currentTime, duration });
      if (!media.paused && Math.abs(media.currentTime - lastWrite) > 3) {
        lastWrite = media.currentTime;
        progress();
      }
    }

    function metadata() {
      if (!ready && resumeAt > 0 && media.duration > 0 && Number.isFinite(media.duration)) {
        media.currentTime = Math.min(resumeAt, Math.max(0, media.duration - 0.25));
        resumeAt = 0;
      }
      timing();
    }

    function frame() {
      if (frameReported || !video?.videoWidth || media.readyState < 2) return;
      frameReported = true;
      callbacks.current.onVideoFrame?.(video);
    }

    async function play(allowMuted: boolean) {
      if (pendingPlay) return;
      const revision = serial;
      const current = () => serial === revision && !lifecycle.signal.aborted;
      pendingPlay = true;
      try {
        if (media.ended) media.currentTime = 0;
        await media.play();
      } catch (error) {
        if (!current() || (error as Error).name === "AbortError") return;
        if (allowMuted && video && (error as Error).name === "NotAllowedError") {
          attemptedMuted = true;
          video.muted = true;
          send({ mutedStart: true });
          try { await video.play(); } catch { if (current()) send({ phase: "ready" }); }
        } else if ((error as Error).name === "NotAllowedError") {
          send({ phase: "ready" });
        }
      } finally {
        if (current()) pendingPlay = false;
      }
    }

    function canPlay() {
      if (!loaded) return;
      clearTimeout(timeout);
      frame();
      const first = !ready;
      ready = true;
      send({ phase: media.paused ? "ready" : "playing", error: "" });
      if (first && wantPlay) void play(true);
    }

    function playing() {
      started = true;
      finished = false;
      send({ phase: "playing", error: "" });
      frame();
    }

    function pause() {
      if (!loaded || !ready) return;
      send({ phase: "ready" });
      progress(true);
    }

    function ended() {
      finished = true;
      progress(true);
      callbacks.current.onEnded?.();
    }

    function waiting() {
      if (!media.paused && ready) send({ phase: "buffering" });
    }

    function reset() {
      ready = false;
      loaded = false;
      pendingPlay = false;
      frameReported = false;
      clearTimeout(timeout);
      controller?.abort();
      media.onerror = null;
      cast?.setSource(null);
      hls?.destroy();
      // hls.js may set disableRemotePlayback when it attaches ManagedMediaSource.
      if (hls && video && originalRemoteDisabled === false) video.disableRemotePlayback = false;
      hls = undefined;
      media.pause();
      media.removeAttribute("src");
      media.load();
    }

    async function open(index: number, guessHls = false) {
      const previous = ++serial;
      reset();
      const target = item.streams[index];
      if (!target) {
        send({ phase: "error", error: "暂时无法播放，请重试或切换线路。" });
        return;
      }
      controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, lifecycle.signal]);
      const isHls = Boolean(target.hls || guessHls);
      const active = () => serial === previous && !signal.aborted;
      send({ phase: "loading", error: "" });

      const fail = (message?: string) => {
        if (!active()) return;
        if (Number.isFinite(media.currentTime) && media.currentTime > 0) resumeAt = media.currentTime;
        if (!media.paused) wantPlay = true;
        const fallback = video && !isHls && !/\.(?:mp4|m4v|webm|mov|ogv)(?:$|[?#])/i.test(target.url);
        if (fallback) void open(index, true);
        else if (index + 1 < item.streams.length) void open(index + 1);
        else {
          reset();
          send({ phase: "error", error: message || "暂时无法播放，请重试或切换线路。" });
        }
      };

      const videoUrl = item.kind === "vod" && !Object.keys(target.headers ?? {}).length
        ? httpUrl(target.url) : undefined;
      const direct = videoUrl?.startsWith("https://") ?? false;
      try {
        const path = direct && videoUrl ? videoUrl : await playbackPath({ ...target, hls: isHls }, signal);
        if (!active()) return;
        const reportMediaError = async (responseText?: string) => {
          if (!active()) return;
          try {
            // Native HLS hides HTTP errors from the media element. Check the
            // same-origin manifest when startup fails before metadata arrives.
            if (!responseText && isHls && media.readyState === 0 && path.startsWith("/api/media/")) {
              const response = await fetch(path, {
                signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
              });
              if (!response.ok) responseText = await response.text();
              else void response.body?.cancel().catch(() => {});
            }
            const detail = path.startsWith("/api/media/") && responseText && JSON.parse(responseText);
            if (typeof detail?.error === "string") {
              fail(detail.error);
              return;
            }
          } catch { /* Keep the generic media error when no server detail is available. */ }
          fail(direct ? "客户端直连播放失败，请检查来源在当前网络是否可用。" : undefined);
        };
        media.onerror = () => { void reportMediaError(); };
        timeout = setTimeout(() => fail("起播超时，请重试或切换来源。"), 18_000);
        loaded = true;
        if (!isHls || media.canPlayType("application/vnd.apple.mpegurl")) {
          media.src = path;
          cast?.setSource("native");
        } else {
          const { default: HlsClient } = await import("hls.js");
          if (!active()) return;
          if (!HlsClient.isSupported()) {
            fail("当前浏览器无法解码 HLS。");
            return;
          }
          const client = new HlsClient({ maxBufferLength: 30 });
          hls = client;
          let recovered = false;
          client.on(HlsClient.Events.ERROR, (_event, data) => {
            if (!active() || !data.fatal) return;
            if (data.type === HlsClient.ErrorTypes.MEDIA_ERROR && !recovered) {
              recovered = true;
              client.recoverMediaError();
            } else void reportMediaError(data.response?.text);
          });
          client.loadSource(path);
          client.attachMedia(media);
          cast?.setSource("mse");
        }
      } catch (error) {
        if (active()) fail(error instanceof Error ? error.message : undefined);
      }
    }

    function seek(seconds: number) {
      if (!ready || !Number.isFinite(seconds) || !Number.isFinite(media.duration) || media.duration <= 0) return;
      const position = Math.min(media.duration, Math.max(0, seconds));
      media.currentTime = position;
      timing();
      progress();
      return { position, duration: media.duration };
    }

    media.volume = Math.max(0, Math.min(1, originalVolume));
    control.current = {
      cast: () => { void cast?.request(); },
      toggle() {
        if (state.phase === "error") {
          wantPlay = true;
          void open(0);
        } else if (attemptedMuted && !media.paused) {
          media.muted = false;
          attemptedMuted = false;
          send({ mutedStart: false });
        } else if (!media.paused) {
          wantPlay = false;
          media.pause();
        } else {
          if (attemptedMuted) {
            media.muted = false;
            attemptedMuted = false;
            send({ mutedStart: false });
          }
          wantPlay = true;
          if (loaded) void play(false);
        }
      },
      retry() { wantPlay = true; void open(0); },
      seek,
      step: delta => seek(media.currentTime + delta),
    };
    const listeners = {
      loadedmetadata: metadata, durationchange: metadata, loadeddata: frame, canplay: canPlay,
      timeupdate: timing, playing, pause, ended, waiting, seeked: timing,
    };
    for (const [event, listener] of Object.entries(listeners)) media.addEventListener(event, listener);
    const onHide = () => { if (document.visibilityState === "hidden") progress(true); };
    const onPageHide = () => progress(true);
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    void open(0);
    return () => {
      lifecycle.abort();
      progress(true);
      control.current = null;
      for (const [event, listener] of Object.entries(listeners)) media.removeEventListener(event, listener);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
      reset();
    };
  }, [item, autoPlay]);

  const place = (node: HTMLMediaElement | null) => { element.current = node; };
  return item.kind === "music"
    ? <audio ref={place} preload="auto" />
    : <video ref={place} className="tv-video" playsInline x-webkit-airplay="allow" aria-hidden="true" preload="auto"
        poster={item.kind === "vod" ? savedFrame(item.key) : undefined} />;
}
