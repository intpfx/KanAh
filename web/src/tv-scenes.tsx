import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { type MediaItem, type PlaybackKind } from "./library";
import { activeLyricIndex, formatTime, type LyricLine } from "./content";
import { ChromeRows, ChromeTitle, frameTheme, type ChromeRow } from "./tv-chrome";
import { initialPlayerState, Player, type PlayerHandle, type PlayerState } from "./player";

export interface SceneHandle {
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
  kind, title, subtitle, item, cover, lyrics = [], rows = [], selected = 0,
  startAt, autoPlay, status, error, menuOpen, handle, onMenu, onSelect,
  onLong, onRetry, onPosition, onEnded,
}: TvSceneProps) {
  const [play, setPlay] = useState<PlayerState>(initialPlayerState);
  const [theme, setTheme] = useState<string>();
  const [focused, setFocused] = useState(selected);
  const [shown, setShown] = useState(true);
  const [touch, setTouch] = useState(0);
  const [seekHud, setSeekHud] = useState("");
  const [hotLyric, setHotLyric] = useState<number>();
  const player = useRef<PlayerHandle>(null);
  const seekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const activeLyric = Math.max(0, activeLyricIndex(lyrics, play.position));
  const visibleLyric = hotLyric ?? activeLyric;
  const failure = error || play.error;
  const displayStatus = failure || status || (play.phase === "buffering" ? "正在缓冲…" : "");
  const hideWhilePlaying = kind !== "music" && shown && play.phase === "playing" && !menuOpen;
  const musicReady = kind === "music" && !!item && play.phase === "ready" && !displayStatus;

  useEffect(() => {
    setFocused(selected);
    setTheme(undefined);
    setHotLyric(undefined);
    setPlay({ ...initialPlayerState, position: startAt || 0 });
    setShown(true);
  }, [item?.key, selected]);
  useEffect(() => {
    if (play.phase === "ready" || play.phase === "error") setShown(true);
  }, [play.phase]);
  useEffect(() => {
    if (!hideWhilePlaying) return;
    const deadline = setTimeout(() => setShown(false), 4000);
    return () => clearTimeout(deadline);
  }, [hideWhilePlaying, touch]);
  useEffect(() => () => clearTimeout(seekTimer.current), []);

  function interact() {
    setTouch(value => value + 1);
    setShown(true);
  }

  function toggle() {
    if (!item) {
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
    move,
    confirm: () => {
      if (kind === "music" && hotLyric !== undefined) selectLyric(hotLyric);
      else if (kind !== "music" && shown && rows.length && (!failure || focused !== selected)) pick(focused);
      else toggle();
    },
    toggle,
    back: () => {
      if (kind === "music") setHotLyric(undefined);
      else if (shown) setShown(false);
      else onMenu();
    },
    longConfirm: () => {
      if (!onLong || (kind !== "music" && (!shown || !rows.length))) return false;
      onLong(focused);
      return true;
    },
  }));

  return <main className={"tv-scene tv-" + kind} aria-label={kind === "vod" ? "流媒体" : "音乐"}>
    {kind === "music" && cover && <img className="tv-cover" src={cover} alt="" referrerPolicy="no-referrer"
      onLoad={event => setTheme(frameTheme(event.currentTarget))} />}
    {item && <Player key={item.key} item={item} handle={player} startAt={startAt} autoPlay={autoPlay}
      onState={setPlay} onPosition={onPosition} onEnded={onEnded}
      onVideoFrame={kind === "vod" ? video => setTheme(frameTheme(video)) : undefined} />}
    {kind === "music" && <div className="tv-music-veil" />}
    <button data-stage="true" className="tv-stage-control" type="button" tabIndex={0}
      aria-label={failure ? "重试播放" : musicReady ? "播放音乐" : "播放或暂停"} onClick={toggle}>
      {musicReady && <span className="tv-play-prompt">播放音乐</span>}
    </button>
    {kind === "vod" && shown && <div className="tv-vod-veil" />}
    {kind === "music" && <div className="tv-lyrics" aria-label="歌词">
      {!lyrics.length ? <p className="tv-lyrics-empty">{status ? "正在载入…" : "暂无歌词"}</p>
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
    {kind !== "music" && shown && !!rows.length &&
      <ChromeRows rows={rows} focus={focused} selected={selected} theme={theme || "#d2d7dc"}
        blocked={menuOpen} onFocus={index => { setFocused(index); interact(); }} onSelect={pick} onLong={onLong} />}
    {(kind === "music" || shown) && title &&
      <ChromeTitle title={title} subtitle={kind === "music" ? subtitle : undefined}
        position={play.position || startAt} duration={play.duration} theme={theme} />}
    {displayStatus && <p className={"tv-status " + (kind === "vod" && !title ? "at-center" : "")} role="status">
      {displayStatus}
    </p>}
    {play.mutedStart && !displayStatus && shown && <p className="tv-status" role="status">按确认键开启声音</p>}
    {seekHud && <output className="tv-seek-hud" aria-live="polite">{seekHud}</output>}
  </main>;
}
