export type CastState = "unavailable" | "available" | "connecting" | "connected";
export type RelayState = "off" | "preparing" | "ready";

// Only the relay action in the cache dialog may start a public transfer.
// An expired choice must never turn into a request for the original source.
export function castAction(state: CastState, relay: RelayState, cached: boolean, publicRelay = false) {
  if (state === "connected" || state === "connecting" || relay === "ready") return "picker";
  if (relay === "preparing") return "cancel";
  if (publicRelay) return cached ? "relay" : "expired";
  return cached ? "options" : "picker";
}

type VideoSource = "native" | "mse" | null;
type AirPlayVideo = HTMLVideoElement & {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
};

interface CastContext {
  source: VideoSource;
  url: string;
  picker: boolean;
  connectedViaAirPlay?: boolean;
  remoteState?: RemotePlaybackState;
}

// "available" means that the system picker can open. Only the browser discovers receivers.
export function castStatus(context: CastContext): { cast: CastState; reason?: string } {
  if (!context.source) return { cast: "unavailable", reason: "请先加载视频，再尝试投屏。" };
  if (context.connectedViaAirPlay || context.remoteState === "connected") return { cast: "connected" };
  if (context.remoteState === "connecting") return { cast: "connecting" };
  if (context.source === "mse" || context.url.startsWith("blob:")) {
    return { cast: "unavailable", reason: "此线路需要浏览器解码，请换用 MP4 或在 Safari 中播放 HLS。" };
  }
  let url: URL | undefined;
  try { url = new URL(context.url); } catch { /* A detached element can have no URL. */ }
  if (!url || !/^https?:$/.test(url.protocol) || /^(?:127\.|0\.0\.0\.0$|\[::1\]$|(?:.*\.)?localhost\.?$)/.test(url.hostname)) {
    return { cast: "unavailable", reason: "电视无法访问本机地址，请改用电视能访问的视频链接。" };
  }
  if (!context.picker) return { cast: "unavailable", reason: "当前浏览器未提供投屏功能，请尝试用 Safari 打开。" };
  return { cast: "available" };
}

export function castError(name: string) {
  switch (name) {
    case "AbortError":
    case "NotAllowedError": return ""; // Dismissing the picker is a normal outcome.
    case "NotFoundError": return "未找到设备，请确认电视已开启投屏并连接同一网络。";
    case "InvalidAccessError": return "请直接点按投屏按钮选择设备。";
    case "NotSupportedError": return "设备无法播放当前线路，请切换线路重试。";
    default: return "无法打开投屏，请稍后重试。";
  }
}

export function createCastControl(video: AirPlayVideo, signal: AbortSignal,
  send: (state: { cast: CastState; castMessage: string }) => void) {
  const remote = video.remote;
  let source: VideoSource = null;
  let revision = 0;
  let pending = false;
  let previous: CastState = "unavailable";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const status = () => castStatus({
    source, url: video.src,
    picker: !video.disableRemotePlayback &&
      (typeof video.webkitShowPlaybackTargetPicker === "function" || typeof remote?.prompt === "function"),
    connectedViaAirPlay: video.webkitCurrentPlaybackTargetIsWireless,
    remoteState: remote?.state,
  });

  function refresh(castMessage = "") {
    if (signal.aborted) return;
    clearTimeout(timer);
    const { cast } = status();
    previous = cast;
    send({ cast, castMessage });
    if (castMessage) timer = setTimeout(() => refresh(), 4200);
  }

  const changed = (event: Event) => refresh(event.type === "disconnect" && previous === "connecting"
    ? "投屏连接失败，请检查设备或切换线路。" : "");
  for (const event of ["connecting", "connect", "disconnect"]) remote?.addEventListener(event, changed, { signal });
  video.addEventListener("webkitcurrentplaybacktargetiswirelesschanged", changed, { signal });
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });

  return {
    feedback: refresh,
    setSource(next: VideoSource) {
      source = next;
      revision++;
      pending = false;
      refresh();
    },
    async request() {
      if (pending || signal.aborted) return;
      const { reason } = status();
      if (reason) { refresh(reason); return false; }
      const current = revision;
      pending = true;
      try {
        // Both pickers require the original user gesture, including to switch back to local playback.
        if (video.webkitShowPlaybackTargetPicker) video.webkitShowPlaybackTargetPicker();
        else if (remote?.prompt) await remote.prompt();
        else { refresh("请在系统投屏菜单中切换设备。"); return false; }
        if (current === revision) refresh();
        return true;
      } catch (error) {
        if (current === revision) refresh(castError(error instanceof Error ? error.name : ""));
        return false;
      } finally {
        if (current === revision) pending = false;
      }
    },
  };
}
