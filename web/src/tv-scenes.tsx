import { useEffect, useLayoutEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { LoaderCircle, Maximize, Minimize, X } from "lucide-react";
import { GlassButton, useMediaQuery } from "./glass";
import { EpisodeGrid, MediaActions, SceneTools, Timeline, Transport } from "./playback-controls";
import type { CacheProgress } from "./cache-progress";
import { type MediaItem, type PlaybackKind, type SavedMedia } from "./library";
import { activeLyricIndex, formatTime, type LyricLine } from "./content";
import { ChromeRows, ChromeTitle, frameTheme, type ChromeRow } from "./tv-chrome";
import { initialPlayerState, Player, type PlayerHandle, type PlayerState } from "./player";

export interface SceneHandle {
  position: () => number;
  startRelay: () => void;
  move: (direction: "up" | "down" | "left" | "right") => void;
  confirm: () => void;
  toggle: () => void;
  back: () => void;
  longConfirm: () => boolean;
}

function tvTime(seconds: number) {
  return formatTime(seconds).padStart(5, "0");
}

interface TvSceneProps {
  kind: PlaybackKind;
  compact: boolean;
  onLines?: () => void;
  onEpisodes?: () => void;
  onFullscreen?: () => void;
  lineName?: string;
  description?: string;
  year?: string;
  cache?: ChromeRow["cache"];
  cacheProgress?: CacheProgress;
  cachedVideo?: SavedMedia;
  onCastOptions?: (entry: SavedMedia) => void;
  onExitMirror?: () => void;
  openCache?: () => void;
  title?: string;
  subtitle?: string;
  item?: MediaItem;
  cover?: string;
  lyrics?: LyricLine[];
  rows?: ChromeRow[];
  selected?: number;
  startAt?: number;
  autoPlay?: boolean;
  status?: string;
  error?: string;
  menuOpen: boolean;
  handle: Ref<SceneHandle>;
  onMenu: () => void;
  onSelect?: (index: number) => void;
  onLong?: (index: number) => void;
  onRetry?: () => void;
  onPosition?: (time: number, duration: number, finished: boolean) => void;
  onEnded?: () => void;
}

export function TvScene({
  kind, compact, onLines, onEpisodes, onFullscreen, lineName, cache, cacheProgress, cachedVideo, openCache, onCastOptions, onExitMirror,
  title, subtitle, description, year, item, cover, lyrics = [], rows = [], selected = 0,
  startAt, autoPlay, status, error, menuOpen, handle, onMenu, onSelect,
  onLong, onRetry, onPosition, onEnded,
}: TvSceneProps) {
  const video = kind === "vod";
  const mirror = !!onExitMirror;
  const landscape = useMediaQuery("(orientation: landscape)");
  const [fullscreen, setFullscreen] = useState(() => !!document.fullscreenElement);
  const immersive = compact && video && (landscape || fullscreen || mirror);
  const [dragging, setDragging] = useState(false);
  const [play, setPlay] = useState<PlayerState>(initialPlayerState);
  const [theme, setTheme] = useState<string>();
  const [focused, setFocused] = useState(selected);
  const [shown, setShown] = useState(true);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [seekHud, setSeekHud] = useState("");
  const [hotLyric, setHotLyric] = useState<number>();
  const player = useRef<PlayerHandle>(null);
  const seekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const activeLyric = Math.max(0, activeLyricIndex(lyrics, play.position));
  const visibleLyric = hotLyric ?? activeLyric;
  const failure = error || play.error;
  const displayStatus = failure || status || (play.phase === "buffering" ? "正在缓冲…" : "");
  const hideWhilePlaying = video && shown && play.phase === "playing" && !menuOpen && !dragging && !play.mutedStart && play.relay === "off" && !play.castMessage;
  const controlsVisible = shown || !video || play.phase !== "playing";
  const isLoading = !!status || (!!item && play.phase === "loading" && !failure);
  const detail = video ? [year, item?.subtitle].filter(Boolean).join(" · ") : subtitle;
  const musicReady = kind === "music" && !!item && play.phase === "ready" && !displayStatus;
  useMirrorWakeLock(mirror && (play.phase === "playing" || play.phase === "buffering"));

  useEffect(() => {
    const update = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);
  useLayoutEffect(() => {
    setDragging(false);
    setFocused(selected);
    setTheme(undefined);
    setHotLyric(undefined);
    setPlay({ ...initialPlayerState, position: startAt || 0 });
    setShown(true);
  }, [item?.key, selected]);
  useLayoutEffect(() => { setShown(true); }, [mirror]);
  useEffect(() => { setDragging(false); }, [compact]);
  useEffect(() => {
    if (play.phase === "ready" || play.phase === "error") setShown(true);
  }, [play.phase]);
  function resetIdle() {
    clearTimeout(idleTimer.current);
    if (hideWhilePlaying) idleTimer.current = setTimeout(() => setShown(false), 4000);
  }
  useEffect(() => {
    resetIdle();
    return () => clearTimeout(idleTimer.current);
  }, [hideWhilePlaying]);
  useEffect(() => () => clearTimeout(seekTimer.current), []);

  function interact() {
    resetIdle();
    setShown(true);
  }

  function toggle() {
    if (!item) {
      if (mirror) return;
      if (onRetry && failure) onRetry();
      else onMenu();
      return;
    }
    interact();
    if (failure && onRetry && kind !== "vod") onRetry();
    else player.current?.toggle();
  }

  function pick(index: number) {
    interact();
    setFocused(index);
    if (index === selected) toggle();
    else onSelect?.(index);
  }

  function move(direction: "up" | "down" | "left" | "right") {
    if (direction === "left" || direction === "right") {
      const next = player.current?.step(direction === "left" ? -10 : 10);
      if (next) {
        setSeekHud(tvTime(next.position) + " / " + tvTime(next.duration));
        clearTimeout(seekTimer.current);
        seekTimer.current = setTimeout(() => setSeekHud(""), 1500);
      }
      return;
    }
    const delta = direction === "up" ? -1 : 1;
    if (kind === "music") {
      if (lyrics.length) setHotLyric(Math.max(0, Math.min(lyrics.length - 1, visibleLyric + delta)));
    } else {
      interact();
      if (rows.length) setFocused(previous => Math.max(0, Math.min(rows.length - 1, previous + delta)));
    }
  }

  function selectLyric(index: number) {
    const lyric = lyrics[index];
    if (!lyric) return;
    player.current?.seek(lyric.time);
    setHotLyric(undefined);
  }

  useImperativeHandle(handle, () => ({
    position: () => play.duration && play.position >= play.duration ? 0 : play.position,
    startRelay: () => player.current?.cast("public"),
    move,
    confirm: () => {
      if (mirror) toggle();
      else if (kind === "music" && hotLyric !== undefined) selectLyric(hotLyric);
      else if (kind !== "music" && shown && rows.length && (!failure || focused !== selected)) pick(focused);
      else toggle();
    },
    toggle,
    back: () => {
      if (onExitMirror) onExitMirror();
      else if (kind === "music") setHotLyric(undefined);
      else if (shown) setShown(false);
      else onMenu();
    },
    longConfirm: () => {
      if (!onLong || (kind !== "music" && (!shown || !rows.length))) return false;
      onLong(focused);
      return true;
    },
  }));

  const timeline = item && <Timeline key={item.key} play={play}
    seek={time => { interact(); player.current?.seek(time); }}
    onDrag={drag => { setDragging(drag); interact(); }} />;
  const transport = item && !failure && !isLoading && <Transport play={play} toggle={toggle}
    step={delta => { interact(); player.current?.step(delta); }} />;
  const currentCache = video ? (cachedVideo?.path ? "saved" : rows[selected]?.cache) : cache;
  const cacheAction = item && onLong && currentCache !== "failed" ? () => onLong(selected) : openCache;
  const actions = <MediaActions lineName={lineName} onLines={onLines}
    onEpisodes={immersive && rows.length ? onEpisodes : undefined}
    cache={currentCache} cacheProgress={cacheProgress} onCache={cacheAction} manage={!item} />;

  return <main className={"tv-scene tv-" + kind} aria-label={video ? "流媒体" : "音乐"}
    data-immersive={immersive} data-visible={controlsVisible} data-mirror={mirror}
    onPointerMove={event => { if (video && event.pointerType === "mouse" && play.phase === "playing") interact(); }}
    onFocus={event => { if (event.target.matches(":focus-visible")) interact(); }}>
    {!video && cover && <img className="tv-cover" src={cover} alt="" referrerPolicy="no-referrer"
      onLoad={event => setTheme(frameTheme(event.currentTarget))} />}
    {!video && <div className="tv-music-veil" />}
    {/* Rebuild only the glass surfaces when the toolbar changes layout, never the player. */}
    {onExitMirror ? <header className="scene-tools mirror-tools" inert={!controlsVisible}>
      <GlassButton className="glass-action" pull={false} onClick={onExitMirror}><X /><span>退出镜像模式</span></GlassButton>
    </header> : <SceneTools key={immersive ? "immersive" : compact ? "touch" : "wide"} video={video} play={play} onMenu={onMenu} fullscreen={fullscreen}
      cache={currentCache} cacheProgress={cacheProgress} manage={!item} onCache={!compact ? cacheAction : undefined}
      onLines={!compact ? onLines : undefined} onFullscreen={!compact && item ? onFullscreen : undefined}
      onCancelCast={() => player.current?.cancelCast()}
      onCast={video && item ? () => { interact(); player.current?.cast(); } : undefined} />}
    <div className="media-stage">
      {item && <Player key={item.key} item={item} cachedVideo={cachedVideo} mirror={mirror} onCastOptions={onCastOptions}
        handle={player} startAt={startAt} autoPlay={autoPlay}
        onState={setPlay} onPosition={onPosition} onEnded={onEnded}
        onVideoFrame={video && !compact ? node => setTheme(frameTheme(node)) : undefined} />}
      {(!compact || video) && (!mirror || item) && <button data-stage="true" className="tv-stage-control" type="button"
        aria-label={failure ? "重试播放" : compact && play.phase !== "ready" ? "显示或隐藏播放控制"
          : musicReady ? "播放音乐" : "播放或暂停"}
        onClick={() => {
          if (!compact || !item || failure || play.phase === "ready") toggle();
          else if (shown && play.phase === "playing" && !play.mutedStart) setShown(false);
          else interact();
        }}>
        {musicReady && <span className="tv-play-prompt">播放音乐</span>}
      </button>}
      {video && shown && <div className="tv-vod-veil" />}
      {compact && video && controlsVisible && <>
        {transport}
        {item && !failure && !mirror && <button type="button" className="expand-video" onClick={onFullscreen}
          aria-label={fullscreen ? "退出全屏" : "全屏"}>{fullscreen ? <Minimize /> : <Maximize />}</button>}
      </>}
      {compact && failure && <div className="playback-failure" role="status">
        <span>{failure}</span>{(!mirror || item) && <button type="button" onClick={toggle}>重试</button>}
      </div>}
      {!(compact && failure) && (displayStatus || isLoading || (play.mutedStart && shown)) && <p className="tv-status" role="status">
        {isLoading && <LoaderCircle className="spinner" size={20} />}
        {displayStatus || (isLoading ? "正在准备…" : compact ? "点按开启声音" : "按确认键开启声音")}
      </p>}
      {seekHud && <output className="tv-seek-hud" aria-live="polite">{seekHud}</output>}
    </div>
    {!video && <div className="tv-lyrics" aria-label="歌词">
      {!lyrics.length ? !failure && !status && <p className="tv-lyrics-empty">暂无歌词</p>
        : compact ? <TouchLyrics lines={lyrics} current={visibleLyric} onPick={selectLyric} />
        : <div className="tv-lyric-track" style={{ transform: "translateY(" + (-17 * visibleLyric) + "%)" }}>
          {lyrics.slice(Math.max(0, visibleLyric - 5), visibleLyric + 6).map((line, offset) => {
            const index = Math.max(0, visibleLyric - 5) + offset;
            return <button key={index} className="tv-lyric" type="button" data-active={index === visibleLyric}
              data-near={Math.abs(index - visibleLyric) < 2} data-manual={hotLyric === index && hotLyric !== activeLyric}
              style={{ top: (50 + 17 * index) + "%" }} onClick={() => selectLyric(index)}>
              {line.text}{index === visibleLyric && line.translation && <small>{line.translation}</small>}
            </button>;
          })}
        </div>}
    </div>}
    {compact ? <div className="touch-details" inert={immersive && !controlsVisible}>
      {video && timeline}
      {!mirror && <div className="touch-meta">
        {title && <div className="now-playing">
          <h1>{title}</h1>
          {detail && <p>{detail}</p>}
        </div>}
        {actions}
      </div>}
      {!video && <>{timeline}{transport}</>}
      {video && !immersive && <div key={item?.movie?.id} className="touch-scroll">
        {rows.length > 1 && <section className="touch-selection">
          <h2>选集 <span>{rows.length} 集</span></h2>
          <EpisodeGrid rows={rows} selected={selected} onPick={pick} />
        </section>}
        {description && <section className="touch-selection">
          <h2>简介</h2><p>{description}</p>
        </section>}
      </div>}
    </div> : <>
      {video && !mirror && shown && !!rows.length &&
        <ChromeRows rows={rows} focus={focused} selected={selected} theme={theme || "#d2d7dc"}
          blocked={menuOpen} onFocus={index => { setFocused(index); interact(); }} onSelect={pick} onLong={onLong} />}
      {!mirror && (!video || shown) && title && <ChromeTitle title={title} subtitle={!video ? subtitle : undefined}
        position={play.position || startAt} duration={play.duration} theme={theme} />}
      {video && shown && <div className="desktop-timeline">{timeline}</div>}
    </>}
    {play.castMessage && <p className="cast-message" role="status">{play.castMessage}</p>}
  </main>;
}

// Opening Control Center can suspend a wake lock. Reacquire only while the
// cache is actually playing in the foreground, and tolerate power-saving mode.
function useMirrorWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !navigator.wakeLock) return;
    let lock: WakeLockSentinel | undefined;
    let generation = 0;
    function update() {
      const current = ++generation;
      if (document.visibilityState !== "visible" || (lock && !lock.released)) return;
      void navigator.wakeLock.request("screen").then(next => {
        if (current === generation) lock = next;
        else void next.release().catch(() => {});
      }).catch(() => {});
    }
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      generation++;
      document.removeEventListener("visibilitychange", update);
      void lock?.release().catch(() => {});
    };
  }, [active]);
}

function TouchLyrics({ lines, current, onPick }: {
  lines: LyricLine[]; current: number; onPick: (index: number) => void;
}) {
  const active = useRef<HTMLButtonElement>(null);
  const [browsing, setBrowsing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function browse() {
    setBrowsing(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setBrowsing(false), 4200);
  }
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!browsing) active.current?.scrollIntoView({ block: "center", behavior: "auto" });
  }, [current, browsing]);
  return <div className="lyric-scroll" onPointerDown={browse} onWheel={browse}>
    {lines.map((line, index) => <button type="button" key={index} ref={current === index ? active : undefined}
      aria-current={current === index ? "true" : undefined} onClick={() => { setBrowsing(false); onPick(index); }}>
      {line.text}{line.translation && <small>{line.translation}</small>}
    </button>)}
  </div>;
}
