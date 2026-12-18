import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  Cast, Check, CheckCheck, ChevronRight, Download, Globe, Layers, ListVideo, LoaderCircle, Maximize,
  Minimize, Pause, Play, RectangleHorizontal, RotateCcw, RotateCw, Search, Volume2, X,
} from "lucide-react";
import { formatTime } from "./content";
import { describeCacheProgress, type CacheProgress } from "./cache-progress";
import { GlassButton, GlassPane } from "./glass";
import { sliderValue } from "./playback-ui";
import type { PlayerState } from "./player";
import type { ChromeRow } from "./tv-chrome";
import { Dialog } from "./ui";

export function CacheCastDialog({ onMirror, onRelay, onClose }: {
  onMirror: () => void; onRelay?: () => void; onClose: () => void;
}) {
  return <Dialog title="投屏缓存" className="cache-cast-dialog" onClose={onClose}>
    <div className="mirror-heading">
      <span className="mirror-icon" aria-hidden="true"><RectangleHorizontal /><RectangleHorizontal /></span>
      <h3>屏幕镜像</h3><span>本机缓存</span>
    </div>
    <p>进入后，打开控制中心的「屏幕镜像」，选择同一 Wi-Fi 下的电视。视频无需公网中转。</p>
    <p className="muted">请保持亮屏。电视会显示整个屏幕，包括通知。</p>
    <button type="button" className="button primary mirror-start" onClick={onMirror}>
      <Play size={18} fill="currentColor" />进入镜像模式
    </button>
    {onRelay && <button type="button" className="relay-start" onClick={onRelay}>
      <Globe size={20} /><span>使用公网中转<small>通过网络传送缓存，需保持页面打开</small></span>
      <ChevronRight size={18} />
    </button>}
  </Dialog>;
}

interface CacheActionProps {
  cache?: ChromeRow["cache"];
  cacheProgress?: CacheProgress;
  manage: boolean;
  onCache?: () => void;
}

// Keep changing counters inside one component so GlassSwap doesn't replay its entrance on every chunk.
function CacheCaption({ task, label }: { task?: ReturnType<typeof describeCacheProgress>; label: string }) {
  return task ? <span className="cache-readout">{task.phase}<strong>{task.metric}</strong></span> : <span>{label}</span>;
}

function CacheAction({ cache, cacheProgress, manage, onCache, glass }: CacheActionProps & { glass?: boolean }) {
  if (!onCache) return null;
  const task = !manage && cache === "saving" ? describeCacheProgress(cacheProgress) : undefined;
  const failed = !manage && cache === "failed";
  const label = manage ? "缓存管理" : failed ? "缓存失败" : cache === "saved" ? "已缓存" : "缓存";
  const hint = failed ? "缓存失败，查看原因并重试" : task && `${task.phase} ${task.metric}，查看缓存管理`;
  const icon = task ? <LoaderCircle className="spinner" /> : failed ? <RotateCw /> : cache === "saved" ? <CheckCheck /> : <Download />;
  const caption = <CacheCaption task={task} label={label} />;
  return glass
    ? <GlassButton className="glass-action cache-action" pull={false} onClick={onCache} aria-label={hint} title={hint}>
        {icon}{caption}
      </GlassButton>
    : <button className="cache-action" type="button" onClick={onCache} aria-label={hint}>{icon}{caption}</button>;
}

export function SceneTools({ video, play, onMenu, onCast, onCancelCast, onLines, onFullscreen, fullscreen, ...cacheAction }: CacheActionProps & {
  video: boolean; play: PlayerState; onMenu: () => void; onCast?: () => void;
  onCancelCast?: () => void; onLines?: () => void; onFullscreen?: () => void; fullscreen: boolean;
}) {
  const connected = play.cast === "connected";
  const casting = play.cast === "connecting";
  const preparing = play.relay === "preparing";
  const text = connected ? "投屏中" : casting ? "连接中" : preparing ? "取消中转"
    : play.relay === "ready" ? "选择电视" : cacheAction.cache === "saved" ? "投屏缓存" : "投屏";
  return <header className="scene-tools">
    <button type="button" className="search-launch" data-glass-host="" aria-haspopup="dialog"
      title="打开菜单 · M" onClick={onMenu}>
      <GlassPane /><Search size={20} /><span>{video ? "搜索影视" : "搜索歌曲或歌手"}</span>
    </button>
    <CacheAction glass {...cacheAction} />
    {onLines && <GlassButton className="glass-action desktop-tool" pull={false} onClick={onLines}
      aria-label="播放线路与来源" title="播放线路与来源 · L"><Layers /></GlassButton>}
    {onCast && <GlassButton className="glass-action cast-action" pull={false} onClick={onCast}
      aria-pressed={connected} aria-busy={casting} title={connected ? "切换或断开投屏" : text}>
      {casting || preparing ? <LoaderCircle className="spinner" /> : <Cast />}<span>{text}</span>
    </GlassButton>}
    {play.relay === "ready" && !connected && <GlassButton className="glass-action desktop-tool" pull={false}
      aria-label="取消缓存投屏" title="取消缓存投屏" onClick={onCancelCast}><X /></GlassButton>}
    {onFullscreen && <GlassButton className="glass-action desktop-tool" pull={false}
      aria-label={fullscreen ? "退出全屏" : "全屏"} onClick={onFullscreen}>
      {fullscreen ? <Minimize /> : <Maximize />}
    </GlassButton>}
  </header>;
}

export function EpisodeGrid({ rows, selected, onPick }: {
  rows: ChromeRow[]; selected: number; onPick: (index: number) => void;
}) {
  const current = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const button = current.current;
    if (!button) return;
    if (button.closest("dialog[open]")) button.focus({ preventScroll: true });
    button.scrollIntoView({ block: "nearest" });
  }, [selected, rows.length]);
  return <div className="episodes">
    {rows.map((row, index) => <button type="button" key={row.id}
      ref={selected === index ? current : undefined}
      title={row.title} aria-current={selected === index ? "true" : undefined} onClick={() => onPick(index)}>
      {selected === index && <Play size={13} fill="currentColor" />}
      <span>{row.title}</span>
      {row.cache === "saved" && <Check aria-label="已缓存" size={15} />}
      {row.cache === "saving" && <LoaderCircle className="spinner" aria-label="正在缓存" size={15} />}
      {!!row.progress && <i style={{ width: (row.progress * 100) + "%" }} />}
    </button>)}
  </div>;
}

export function MediaActions({ lineName, onLines, onEpisodes, ...cacheAction }: CacheActionProps & {
  lineName?: string; onLines?: () => void; onEpisodes?: () => void;
}) {
  return <div className="media-actions">
    {onEpisodes && <button type="button" onClick={onEpisodes}><ListVideo />选集</button>}
    {onLines && <button type="button" onClick={onLines} aria-label="切换线路">
      <Layers /><span>{lineName || "线路"}</span>
    </button>}
    <CacheAction {...cacheAction} />
  </div>;
}

export function Transport({ play, toggle, step }: {
  play: PlayerState; toggle: () => void; step: (seconds: number) => void;
}) {
  const playing = play.phase === "playing" || play.phase === "buffering";
  const label = play.mutedStart ? "开启声音" : playing ? "暂停" : "播放";
  const Icon = play.mutedStart ? Volume2 : playing ? Pause : Play;
  return <div className="transport">
    <button type="button" aria-label="快退 10 秒" disabled={!play.duration} onClick={() => step(-10)}>
      <RotateCcw /><span>10</span>
    </button>
    <button type="button" aria-label={label} className="toggle-play" onClick={toggle}>
      <Icon fill={play.mutedStart ? "none" : "currentColor"} />
    </button>
    <button type="button" aria-label="快进 10 秒" disabled={!play.duration} onClick={() => step(10)}>
      <RotateCw /><span>10</span>
    </button>
  </div>;
}

export function Timeline({ play, seek, onDrag }: {
  play: PlayerState; seek: (time: number) => void; onDrag: (dragging: boolean) => void;
}) {
  const [preview, setPreview] = useState<number>();
  const drag = useRef<number | null>(null);
  const duration = play.duration;
  const time = sliderValue(preview ?? play.position, duration);
  const fraction = duration ? time / duration : 0;
  function finish() {
    drag.current = null;
    setPreview(undefined);
    onDrag(false);
  }
  return <div className="timeline">
    <span>{formatTime(time)}</span>
    <input type="range" aria-label="播放进度" aria-valuetext={formatTime(time)} min="0" max={duration || 1}
      step="0.1" value={time} disabled={!duration} style={{ "--played": fraction * 100 + "%" } as CSSProperties}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        drag.current = event.pointerId;
        event.currentTarget.setPointerCapture(event.pointerId);
        onDrag(true);
      }}
      onChange={event => {
        const value = event.currentTarget.valueAsNumber;
        if (drag.current === null) seek(value);
        else setPreview(value);
      }}
      onPointerUp={event => {
        if (drag.current !== event.pointerId) return;
        seek(event.currentTarget.valueAsNumber);
        finish();
      }}
      onLostPointerCapture={event => { if (drag.current === event.pointerId) finish(); }}
      onPointerCancel={finish} />
    <span>{duration ? formatTime(duration) : "–:––"}</span>
  </div>;
}
