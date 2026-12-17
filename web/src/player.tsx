import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import type Hls from "hls.js";
import { castAction, createCastControl, type CastState, type RelayState } from "./cast";
import { connectCachedVideo } from "./cache-cast";
import { httpUrl } from "./content";
import { playbackPath, readLocal, savePreference, type MediaItem, type SavedMedia } from "./library";

export interface PlayerState {
  phase: "loading" | "ready" | "playing" | "buffering" | "error";
  position: number;
  duration: number;
  mutedStart: boolean;
  error: string;
  cast: CastState;
  relay: RelayState;
  castMessage: string;
}

export const initialPlayerState: PlayerState = {
  phase: "loading", position: 0, duration: 0, mutedStart: false, error: "",
  cast: "unavailable", relay: "off", castMessage: "",
};

export interface PlayerHandle {
  cast: (mode?: "public") => void;
  cancelCast: () => void;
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
  cachedVideo?: SavedMedia;
  mirror?: boolean;
  onCastOptions?: (entry: SavedMedia) => void;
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
  const cacheChanged = useRef<() => void>(() => {});
  const callbacks = useRef(props);
  const control = useRef<PlayerHandle | null>(null);
  callbacks.current = props;

  useImperativeHandle(handle, () => ({
    cast: mode => control.current?.cast(mode),
    cancelCast: () => control.current?.cancelCast(),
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

    let bridge: AbortController | undefined;
    let castPath = "";
    let boundCache: SavedMedia | undefined;
    let choiceDeadline: ReturnType<typeof setTimeout> | undefined;
    cacheChanged.current = () => {
      if (boundCache && boundCache.path !== callbacks.current.cachedVideo?.path) {
        clearTimeout(choiceDeadline);
        bridge?.abort();
        bridge = undefined;
        boundCache = undefined;
        castPath = "";
        reset();
        send({ relay: "off", phase: "error", error: "缓存已移除，投屏已停止。" });
      }
    };
    const cast = video && createCastControl(video, lifecycle.signal, update => {
      const disconnected = (state.cast === "connected" || state.cast === "connecting") && update.cast === "available";
      if (update.cast === "connected") clearTimeout(choiceDeadline);
      send(update);
      if (disconnected && bridge) restoreCache(update.castMessage);
    });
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
      if (first && castPath) {
        send({ relay: "ready" });
        choiceDeadline = setTimeout(() => {
          if (bridge && state.cast !== "connected") restoreCache("未选择电视，已返回本机缓存。");
        }, 60_000);
        cast?.feedback("缓存已就绪，点「选择电视」开始投屏。请保持页面打开。");
      }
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
      if (bridge) restoreCache();
      if (!callbacks.current.mirror) callbacks.current.onEnded?.();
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
      if (hls && video && originalRemoteDisabled === false && !callbacks.current.mirror) video.disableRemotePlayback = false;
      hls = undefined;
      media.pause();
      media.removeAttribute("src");
      media.load();
    }

    function restoreCache(message = "") {
      clearTimeout(choiceDeadline);
      bridge?.abort();
      bridge = undefined;
      const resetPath = castPath;
      castPath = "";
      send({ relay: "off" });
      if (resetPath && !lifecycle.signal.aborted && boundCache?.path) {
        resumeAt = media.currentTime || resumeAt;
        wantPlay = !media.paused && !media.ended;
        void open(0, false, boundCache.path);
      }
      if (message) cast?.feedback(message);
    }

    async function requestCast(mode?: "public") {
      if (!cast || !video || callbacks.current.mirror) return;
      const cached = callbacks.current.cachedVideo;
      const action = castAction(state.cast, state.relay, !!cached?.path, mode === "public");
      if (action === "cancel") return restoreCache();
      if (action === "options" && cached) return callbacks.current.onCastOptions?.(cached);
      if (action === "picker") {
        const session = bridge;
        const accepted = await cast.request();
        if (accepted === false && session && session === bridge && state.cast !== "connected") {
          restoreCache(state.castMessage);
        }
        return;
      }
      if (action !== "relay" || !cached?.browser || !cached.path) {
        cast.feedback("缓存已变更，请重新选择。");
        return;
      }
      if (bridge) return;
      if (cached.hls && !video.canPlayType("application/vnd.apple.mpegurl")) {
        cast.feedback("此浏览器无法原生投屏 HLS 缓存，请在支持原生 HLS 的设备上缓存并播放。");
        return;
      }
      if (!video.remote?.prompt && !("webkitShowPlaybackTargetPicker" in video)) {
        cast.feedback("当前浏览器没有投屏选择器。");
        return;
      }
      const current = bridge = new AbortController();
      const signal = AbortSignal.any([current.signal, lifecycle.signal]);
      try {
        send({ relay: "preparing" });
        cast.feedback("正在准备公网中转…");
        const path = await connectCachedVideo(cached, signal, () => {
          if (!signal.aborted) restoreCache("缓存投屏已断开，请保持页面打开并重试。");
        });
        if (signal.aborted) return;
        if (callbacks.current.cachedVideo?.id !== cached.id) return restoreCache();
        boundCache = cached;
        castPath = path;
        resumeAt = media.currentTime;
        wantPlay = !media.paused;
        await open(0, false, castPath);
      } catch {
        if (!signal.aborted) restoreCache("缓存投屏连接失败，请检查网络后重试。");
      }
    }

    async function open(index: number, guessHls = false, override?: string) {
      const previous = ++serial;
      reset();
      const target = override ? { url: override, hls: callbacks.current.cachedVideo?.hls } : item.streams[index];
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
        if (castPath) return restoreCache("缓存投屏加载失败，已返回本机播放。");
        if (Number.isFinite(media.currentTime) && media.currentTime > 0) resumeAt = media.currentTime;
        if (!media.paused) wantPlay = true;
        if (callbacks.current.mirror) {
          reset();
          send({ phase: "error", error: "本机缓存无法播放，请退出镜像模式后检查缓存。" });
          return;
        }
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
        const path = override ?? (direct && videoUrl ? videoUrl : await playbackPath({ ...target, hls: isHls }, signal));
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
        // Native HLS can fetch segments outside the service worker. Use the
        // in-page demuxer for local playlists, and native playback for the TV URL.
        const native = !!media.canPlayType("application/vnd.apple.mpegurl");
        const preferMse = isHls && (!native || path.startsWith("/__kanah_cache/"));
        const HlsClient = preferMse ? (await import("hls.js")).default : undefined;
        if (!active()) return;
        if (!HlsClient?.isSupported()) {
          if (isHls && !native) return fail("当前浏览器无法解码 HLS。");
          media.src = path;
          cast?.setSource("native");
        } else {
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
      cast: mode => { void requestCast(mode); },
      cancelCast: () => { if (bridge && state.cast !== "connected") restoreCache(); },
      toggle() {
        if (state.phase === "error") {
          wantPlay = true;
          void open(0, false, boundCache?.path);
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
      retry() { wantPlay = true; void open(0, false, boundCache?.path); },
      seek,
      step: delta => seek(media.currentTime + delta),
    };
    const listeners = {
      loadedmetadata: metadata, durationchange: metadata, loadeddata: frame, canplay: canPlay,
      timeupdate: timing, playing, pause, ended, waiting, seeked: timing,
    };
    for (const [event, listener] of Object.entries(listeners)) media.addEventListener(event, listener);
    const onHide = () => { if (document.visibilityState === "hidden") progress(true); };
    const onPageHide = () => {
      progress(true);
      if (bridge) restoreCache();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    void open(0);
    return () => {
      clearTimeout(choiceDeadline);
      lifecycle.abort();
      cacheChanged.current = () => {};
      progress(true);
      control.current = null;
      for (const [event, listener] of Object.entries(listeners)) media.removeEventListener(event, listener);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
      reset();
      // Do not carry a previous source's muted autoplay fallback into a
      // user-initiated cache playback on the same video element.
      if (attemptedMuted && video) video.muted = false;
    };
  }, [item, autoPlay]);

  useEffect(() => cacheChanged.current(), [props.cachedVideo?.path]);

  const place = (node: HTMLMediaElement | null) => { element.current = node; };
  return item.kind === "music"
    ? <audio ref={place} preload="auto" />
    : <video ref={place} className="tv-video" playsInline disableRemotePlayback={props.mirror}
        x-webkit-airplay={props.mirror ? "deny" : "allow"} aria-hidden="true" preload="auto"
        poster={item.kind === "vod" ? savedFrame(item.key) : undefined} />;
}
