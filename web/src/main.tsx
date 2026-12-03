import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  localMovies, parseLyrics,
  type Library, type MovieDetails, type MovieInfo, type Track, type TrackAssets,
} from "./content";
import {
  api, defaultMovieSource, durableItem, episodeItem, getLibrary, getView, localTracks,
  movieDetails, movieLanding, musicKey, playbackPath, readLocal, saveLocal, savePreference,
  searchTracks, trackAssets, trackItem, withBuiltinSources, withSavedPlayback, type CacheInfo, type MediaItem,
  type Progress, type SavedMedia, type View,
} from "./library";
import { SearchDialog } from "./search";
import { SourceDialog, type SourceTab } from "./settings";
import { TvIcon, type ChromeRow } from "./tv-chrome";
import { TvScene, type SceneHandle } from "./tv-scenes";
import { TvSettings } from "./tv-settings";
import { Dialog, errorText } from "./ui";

interface FilmSession {
  sourceId: string;
  details: MovieDetails;
  line: number;
  episode: number;
  item: MediaItem;
  playable: MediaItem;
  startAt: number;
  autoPlay: boolean;
}

interface MusicSession {
  track: Track;
  assets: TrackAssets;
  displayCover: string;
  item: MediaItem;
  playable: MediaItem;
  queue: Track[];
  startAt: number;
  autoPlay: boolean;
}

function isRetiredMedia(item: MediaItem) {
  return item.movie?.id.startsWith("demo-") === true || item.track?.id === "demo-echo";
}

function recoverRecords<T extends { item: MediaItem }>(name: string): Record<string, T> {
  return Object.fromEntries(Object.entries(readLocal<Record<string, T>>(name, {})).filter(([, value]) => !isRetiredMedia(value.item)));
}

const directions = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" } as const;

function App() {
  const [view, setView] = useState<View>(getView);
  const viewRef = useRef(view);
  const [library, setLibrary] = useState(getLibrary);
  const libraryRef = useRef(library);
  const [film, setFilm] = useState<FilmSession | null>(null);
  const [music, setMusic] = useState<MusicSession | null>(null);
  const [vodState, setVodState] = useState({ busy: "", error: "" });
  const [musicState, setMusicState] = useState({ busy: "", error: "" });
  const vodRequest = useRef<AbortController | undefined>(undefined);
  const musicRequest = useRef<AbortController | undefined>(undefined);
  const [progress, setProgress] = useState(() => recoverRecords<Progress>("progress"));
  const progressRef = useRef(progress);
  const [saved, setSaved] = useState(() => recoverRecords<SavedMedia>("saved"));
  const savedRef = useRef(saved);
  const [pending, setPending] = useState(new Set<string>());
  const activeSaves = useRef(new Set<string>());
  const [menu, setMenu] = useState(false);
  const [settings, setSettings] = useState<SourceTab>();
  const [lineMenu, setLineMenu] = useState(false);
  const [message, setMessage] = useState("");
  const scene = useRef<SceneHandle>(null);
  const opened = useRef(new Set<View>());
  const overlay = menu || Boolean(settings) || lineMenu;
  const keyboardState = useRef({ overlay, lineMenu, settings, menu, view });
  keyboardState.current = { overlay, lineMenu, settings, menu, view };
  const confirm = useRef<{ timer: ReturnType<typeof setTimeout>; long: boolean } | null>(null);

  const recent = useMemo(() => Object.values(progress).filter(entry => entry.item.kind === "vod")
    .sort((a, b) => b.updated - a.updated)
    .filter((entry, index, array) => array.findIndex(candidate => candidate.item.movie?.id === entry.item.movie?.id
      && candidate.item.movie?.sourceId === entry.item.movie?.sourceId) === index).slice(0, 16), [progress]);
  const lyrics = useMemo(() => music ? parseLyrics(music.assets.lyric, music.assets.translation) : [], [music?.assets]);

  function updateRoute(next: View) {
    const previous = viewRef.current;
    if (next === previous) return;
    if (previous === "vod") {
      if (vodRequest.current) opened.current.delete("vod");
      vodRequest.current?.abort();
      vodRequest.current = undefined;
      setVodState({ busy: "", error: "" });
      setFilm(value => value && { ...value, autoPlay: false });
    }
    if (previous === "music") {
      if (musicRequest.current) opened.current.delete("music");
      musicRequest.current?.abort();
      musicRequest.current = undefined;
      setMusicState({ busy: "", error: "" });
      setMusic(value => value && { ...value, autoPlay: false });
    }
    viewRef.current = next;
    setView(next);
    savePreference("view", next);
  }

  function route(next: View) {
    setMenu(false);
    setSettings(undefined);
    setLineMenu(false);
    updateRoute(next);
    if (location.hash !== "#" + next) location.hash = next;
  }

  function removeKeyPress() {
    if (!confirm.current) return;
    clearTimeout(confirm.current.timer);
    confirm.current = null;
  }

  useEffect(() => {
    if (!/^#(?:vod|music|settings)$/.test(location.hash)) history.replaceState(null, "", "#" + viewRef.current);
    const hash = () => {
      if (location.hash === "#live") { route("vod"); return; }
      if (!/^#(?:vod|music|settings)$/.test(location.hash)) return;
      updateRoute(getView());
    };
    const keyDown = (event: KeyboardEvent) => {
      const state = keyboardState.current;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const typing = !!target?.closest("input, textarea, select, [contenteditable]");
      const toggleMenu = event.key === "ContextMenu" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")
        || (!typing && !event.metaKey && !event.ctrlKey && (event.key.toLowerCase() === "m" || event.key === "/"));
      if (toggleMenu) {
        event.preventDefault();
        if (event.repeat) return;
        removeKeyPress();
        setSettings(undefined);
        setLineMenu(false);
        setMenu(value => !value);
        return;
      }
      if (state.overlay || typing || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      if (event.key.toLowerCase() === "f") {
        event.preventDefault();
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
        else void document.documentElement.requestFullscreen?.().catch(() => {});
        return;
      }
      if (state.view === "settings") {
        if (event.key === "Escape") { event.preventDefault(); setMenu(true); }
        return;
      }
      const direction = directions[event.key as keyof typeof directions];
      if (direction) {
        event.preventDefault();
        scene.current?.move(direction);
      } else if (event.key === "Escape" || event.key === "Backspace") {
        event.preventDefault();
        scene.current?.back();
      } else if (event.key.toLowerCase() === "l" && state.view === "vod") {
        event.preventDefault();
        setLineMenu(true);
      } else if (event.key.toLowerCase() === "c") {
        event.preventDefault();
        if (!event.repeat) scene.current?.longConfirm();
      } else if (event.key === " " || event.key === "MediaPlayPause") {
        event.preventDefault();
        if (!event.repeat) scene.current?.toggle();
      } else if (event.key === "Enter" && !target?.closest("a, [data-open-menu]")) {
        event.preventDefault();
        if (event.repeat || confirm.current) return;
        const timer = setTimeout(() => {
          if (confirm.current && !keyboardState.current.overlay) confirm.current.long = scene.current?.longConfirm() ?? false;
        }, 650);
        confirm.current = { timer, long: false };
      }
    };
    const keyUp = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || !confirm.current) return;
      if (!keyboardState.current.overlay) {
        event.preventDefault();
        if (!confirm.current.long) scene.current?.confirm();
      }
      removeKeyPress();
    };
    window.addEventListener("hashchange", hash);
    window.addEventListener("keydown", keyDown);
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", removeKeyPress);
    return () => {
      window.removeEventListener("hashchange", hash);
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", removeKeyPress);
      removeKeyPress();
      vodRequest.current?.abort();
      musicRequest.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!message) return;
    const deadline = setTimeout(() => setMessage(""), 4200);
    return () => clearTimeout(deadline);
  }, [message]);

  function changeLibrary(update: (state: Library) => Library) {
    const next = withBuiltinSources(update(libraryRef.current));
    try {
      saveLocal("library", next);
      libraryRef.current = next;
      setLibrary(next);
    } catch (error) {
      setMessage(errorText(error, "无法保存来源。"));
      throw error;
    }
  }

  function writeSaved(update: (state: Record<string, SavedMedia>) => Record<string, SavedMedia>) {
    const next = update(savedRef.current);
    saveLocal("saved", next);
    savedRef.current = next;
    setSaved(next);
  }

  function forgetSaved(entry: SavedMedia) {
    writeSaved(previous => {
      const next = { ...previous };
      delete next[entry.item.key];
      return next;
    });
  }

  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reconcile = async (entries: SavedMedia[]) => {
      const waiting: SavedMedia[] = [];
      for (let index = 0; index < entries.length && !abort.signal.aborted; index += 8) {
        await Promise.all(entries.slice(index, index + 8).map(async entry => {
          try {
            const response = await fetch("/api/cache/" + entry.id, { signal: abort.signal });
            if (abort.signal.aborted || activeSaves.current.has(entry.item.key) || savedRef.current[entry.item.key] !== entry) return;
            if (response.status === 404) forgetSaved(entry);
            else if (response.status === 202) waiting.push(entry);
            else if (response.status === 200 && !entry.path) {
              const info = await response.json() as CacheInfo;
              if (!abort.signal.aborted && savedRef.current[entry.item.key] === entry) {
                writeSaved(previous => ({ ...previous, [entry.item.key]: { ...entry, ...info } }));
              }
            }
          } catch { /* Keep local references when the service is temporarily unavailable. */ }
        }));
      }
      if (waiting.length && !abort.signal.aborted) timer = setTimeout(() => void reconcile(waiting), 2200);
    };
    void reconcile(Object.values(savedRef.current));
    return () => { clearTimeout(timer); abort.abort(); };
  }, []);

  function remember(item: MediaItem, position: number, duration: number, finished: boolean) {
    if (!Number.isFinite(position) || !Number.isFinite(duration) || duration <= 0 || (position < 0.5 && !finished)) return;
    const old = progressRef.current[item.key];
    if (old?.finished === finished && Math.abs(old.position - position) < 0.5) return;
    const next = {
      ...progressRef.current, [item.key]: { item: durableItem(item), position, duration, finished, updated: Date.now() },
    };
    const trimmed = Object.fromEntries(Object.entries(next).sort((a, b) => b[1].updated - a[1].updated).slice(0, 100));
    progressRef.current = trimmed;
    savePreference("progress", trimmed);
    setProgress(trimmed);
  }

  function resumeAt(key: string) {
    const entry = progressRef.current[key];
    return entry && !entry.finished ? entry.position : 0;
  }

  function selectEpisode(sourceId: string, details: MovieDetails, line: number, episode: number, autoPlay: boolean) {
    const item = episodeItem(libraryRef.current, details, sourceId, line, episode);
    const playable = withSavedPlayback(item, savedRef.current[item.key]);
    setFilm({ sourceId, details, line, episode, item, playable, startAt: resumeAt(item.key), autoPlay });
  }

  function openDetails(sourceId: string, details: MovieDetails, autoPlay: boolean, requested?: MediaItem) {
    const previous = requested?.movie;
    const index = previous ? details.lines.findIndex(entry => entry.id === previous.lineId) : -1;
    const line = index >= 0 ? index : details.lines.findIndex(entry => entry.episodes.length);
    if (line < 0) return false;
    const episodes = details.lines[line].episodes;
    const position = previous && index >= 0 ? episodes.findIndex(episode => episode.id === previous.episodeId) : -1;
    if (requested && position < 0) return false;
    selectEpisode(sourceId, details, line, Math.max(0, position), autoPlay);
    return true;
  }

  function beginVod() {
    vodRequest.current?.abort();
    const request = new AbortController();
    vodRequest.current = request;
    return request;
  }

  function endVod(request: AbortController) {
    if (vodRequest.current === request) vodRequest.current = undefined;
  }

  async function openMovie(sourceId: string, summary: MovieInfo, autoPlay = true, requested?: MediaItem) {
    opened.current.add("vod");
    route("vod");
    const request = beginVod();
    const existing = requested && savedRef.current[requested.key];
    const cached: FilmSession | null = requested && existing?.path ? {
      sourceId, details: { ...summary, lines: [] }, line: 0, episode: 0, item: requested,
      playable: withSavedPlayback(requested, existing), startAt: resumeAt(requested.key), autoPlay,
    } : null;
    setFilm(cached);
    setVodState({ busy: cached ? "" : "正在读取详情与选集…", error: "" });
    try {
      const detail = await movieDetails(libraryRef.current, sourceId, summary.id, request.signal);
      if (request.signal.aborted) return;
      if (cached && requested?.movie) {
        const line = detail.lines.findIndex(entry => entry.id === requested.movie?.lineId);
        const episode = detail.lines[line]?.episodes.findIndex(entry => entry.id === requested.movie?.episodeId) ?? -1;
        if (line >= 0 && episode >= 0) {
          const item = episodeItem(libraryRef.current, detail, sourceId, line, episode);
          setFilm(value => value === cached ? { ...cached, details: detail, line, episode, item } : value);
        }
      } else if (!openDetails(sourceId, detail, autoPlay, requested)) {
        throw new Error(requested ? "该集已从来源移除。" : "此资源暂时没有可播放的剧集。");
      }
      setVodState({ busy: "", error: "" });
    } catch (error) {
      if (!request.signal.aborted && !cached) setVodState({ busy: "", error: errorText(error, "影视来源暂不可用。") });
    } finally {
      endVod(request);
    }
  }

  function openStoredFilm(item: MediaItem, autoPlay = true) {
    const ref = item.movie;
    if (!ref) return;
    void openMovie(ref.sourceId, {
      id: ref.id, title: item.title, poster: item.poster || "", year: "", description: "", remarks: "",
    }, autoPlay, item);
  }

  async function loadFilmLanding() {
    opened.current.add("vod");
    const request = beginVod();
    setVodState({ busy: "正在加载影视…", error: "" });
    const source = defaultMovieSource(libraryRef.current);
    try {
      const { items } = await movieLanding(source, request.signal);
      let found = false;
      for (const summary of items.slice(0, 5)) {
        if (request.signal.aborted) return;
        const detail = await movieDetails(libraryRef.current, source.id, summary.id, request.signal)
          .catch(() => undefined);
        if (request.signal.aborted) return;
        if (detail && openDetails(source.id, detail, false)) {
          found = true;
          break;
        }
      }
      if (!found) throw new Error("西瓜资源站暂时没有可直接播放的资源。");
      setVodState({ busy: "", error: "" });
    } catch (error) {
      if (!request.signal.aborted) setVodState({ busy: "", error: errorText(error, "西瓜资源站暂不可用。") });
    } finally {
      endVod(request);
    }
  }

  function beginMusic() {
    musicRequest.current?.abort();
    const request = new AbortController();
    musicRequest.current = request;
    setMusicState({ busy: "正在准备歌曲…", error: "" });
    return request;
  }

  async function prepareMusic(track: Track, queue: Track[], autoPlay: boolean, request: AbortController) {
    const key = musicKey(track);
    const extras = savedRef.current[key];
    const assets = extras?.path
      ? { url: "", cover: extras.item.poster || "", lyric: extras.lyric || "", translation: extras.translation || "" }
      : await trackAssets(track, request.signal);
    if (request.signal.aborted) return;
    const item = trackItem(track, assets);
    const displayCover = assets.cover ? await playbackPath({ url: assets.cover }, request.signal).catch(() => assets.cover) : "";
    if (request.signal.aborted) return;
    setMusic({
      track, assets, displayCover, queue, item, playable: withSavedPlayback(item, extras),
      startAt: resumeAt(key), autoPlay,
    });
  }

  async function connectMusic(request: AbortController, select: () => Promise<void>) {
    try {
      await select();
      if (!request.signal.aborted) setMusicState({ busy: "", error: "" });
    } catch (error) {
      if (!request.signal.aborted) setMusicState({ busy: "", error: errorText(error, "音乐服务暂不可用。") });
    } finally {
      if (musicRequest.current === request) musicRequest.current = undefined;
    }
  }

  function openMusic(track: Track, queue: Track[] = [track], autoPlay = true) {
    opened.current.add("music");
    route("music");
    const request = beginMusic();
    setMusic(null);
    void connectMusic(request, () => prepareMusic(track, queue, autoPlay, request));
  }

  function loadMusicLanding() {
    opened.current.add("music");
    const request = beginMusic();
    void connectMusic(request, async () => {
      const saved = Object.values(savedRef.current).flatMap(entry => entry.item.track && entry.path ? [entry.item.track] : []);
      const results = saved.length ? saved : (await searchTracks(Math.random() < 0.5 ? "热歌" : "新歌", 1, request.signal)).tracks;
      if (!results.length) throw new Error("暂无可播放歌曲，请使用全局搜索");
      const selected = results[Math.floor(Math.random() * results.length)];
      await prepareMusic(selected, results, true, request);
    });
  }

  useEffect(() => {
    if (opened.current.has(view)) return;
    opened.current.add(view);
    if (view === "vod") {
      const entry = Object.values(progressRef.current).filter(entry => entry.item.kind === "vod" && !entry.finished)
        .sort((a, b) => b.updated - a.updated)[0];
      if (entry) openStoredFilm(entry.item, false);
      else void loadFilmLanding();
    }
    if (view === "music") {
      const last = Object.values(progressRef.current).filter(entry => entry.item.kind === "music")
        .sort((a, b) => b.updated - a.updated)[0]?.item.track;
      const track = last && (localTracks(libraryRef.current).find(entry => entry.id === last.id) || last);
      if (track) openMusic(track, [track], false);
      else loadMusicLanding();
    }
  }, [view]);

  async function saveCache(item: MediaItem, assets?: TrackAssets) {
    const existing = savedRef.current[item.key];
    if (existing?.path) { setSettings("cache"); return; }
    const stream = item.streams[0];
    if (!stream || activeSaves.current.has(item.key)) return;
    const entry = existing || {
      id: crypto.randomUUID(), item: durableItem(item), lyric: assets?.lyric, translation: assets?.translation,
    };
    activeSaves.current.add(item.key);
    setPending(new Set(activeSaves.current));
    try {
      writeSaved(value => ({ ...value, [item.key]: entry }));
      const path = await playbackPath(stream);
      const info = await api<CacheInfo>("/api/cache", { data: { id: entry.id, path } });
      writeSaved(value => ({ ...value, [item.key]: { ...entry, ...info } }));
      setMessage("已缓存 " + item.title);
    } catch (error) {
      try {
        const response = await fetch("/api/cache/" + entry.id);
        if (response.status === 404) forgetSaved(entry);
        if (response.status === 200) {
          const info = await response.json() as CacheInfo;
          writeSaved(value => ({ ...value, [item.key]: { ...entry, ...info } }));
          setMessage("已缓存 " + item.title);
          return;
        }
      } catch { /* Keep the ID for reconciliation. */ }
      setMessage(errorText(error, "无法缓存当前媒体。"));
    } finally {
      activeSaves.current.delete(item.key);
      setPending(new Set(activeSaves.current));
    }
  }

  async function removeCache(entry: SavedMedia) {
    await api("/api/cache/" + entry.id, { method: "DELETE" });
    forgetSaved(entry);
    if (entry.path && film?.playable.streams[0]?.url === entry.path && film.item.streams.length) {
      setFilm({ ...film, playable: film.item, startAt: resumeAt(film.item.key), autoPlay: false });
    }
    if (entry.path && music?.playable.streams[0]?.url === entry.path && entry.item.track) {
      const track = localTracks(libraryRef.current).find(item => item.id === entry.item.track?.id) || entry.item.track;
      openMusic(track, [track], false);
    }
    setMessage("已删除 " + entry.item.title + " 的缓存");
  }

  function playCache(entry: SavedMedia) {
    if (entry.item.kind === "vod") openStoredFilm(entry.item);
    else if (entry.item.track) openMusic(entry.item.track);
  }

  const filmEpisodes = film?.details.lines[film.line]?.episodes ?? [];
  const rows: ChromeRow[] = film ? filmEpisodes.map((episode, index) => {
    const item = episodeItem(library, film.details, film.sourceId, film.line, index);
    const watched = progress[item.key];
    return {
      id: episode.id, title: episode.label,
      progress: watched?.duration ? Math.max(0, Math.min(watched.position / watched.duration, 1)) : 0,
      cache: saved[item.key]?.path ? "saved" : pending.has(item.key) ? "saving" : undefined,
    };
  }) : [];
  const onMenu = () => setMenu(true);

  return <div className="tv-app" onContextMenu={event => {
    if (overlay || (event.target instanceof HTMLElement && event.target.closest("input,textarea"))) return;
    event.preventDefault();
    onMenu();
  }}>
    {view === "vod" && <TvScene kind="vod" handle={scene} menuOpen={overlay} onMenu={onMenu}
      title={film?.item.title} rows={rows} selected={film?.episode} item={film?.playable}
      startAt={film ? (film.autoPlay ? film.startAt : resumeAt(film.item.key)) : undefined}
      autoPlay={film?.autoPlay} status={vodState.busy} error={vodState.error}
      onRetry={() => void loadFilmLanding()} onPosition={film && ((time, duration, end) => remember(film.item, time, duration, end)) || undefined}
      onSelect={index => { if (film) selectEpisode(film.sourceId, film.details, film.line, index, true); }}
      onLong={film ? index => {
        if (filmEpisodes[index]) void saveCache(episodeItem(library, film.details, film.sourceId, film.line, index));
      } : undefined}
      onEnded={film && film.episode + 1 < filmEpisodes.length
        ? () => selectEpisode(film.sourceId, film.details, film.line, film.episode + 1, true) : undefined} />}
    {view === "music" && <TvScene kind="music" handle={scene} menuOpen={overlay} onMenu={onMenu}
      title={music?.track.title} subtitle={music?.track.artist} cover={music?.displayCover} lyrics={lyrics}
      item={music?.playable} startAt={music ? (music.autoPlay ? music.startAt : resumeAt(music.item.key)) : undefined}
      autoPlay={music?.autoPlay} status={musicState.busy} error={musicState.error}
      onRetry={() => music ? openMusic(music.track, music.queue) : loadMusicLanding()}
      onLong={music ? () => void saveCache(music.item, music.assets) : undefined}
      onPosition={music ? (time, duration, end) => remember(music.item, time, duration, end) : undefined}
      onEnded={music ? () => {
        const index = music.queue.findIndex(track => track.id === music.track.id);
        if (index >= 0 && index + 1 < music.queue.length) openMusic(music.queue[index + 1], music.queue);
      } : undefined} />}
    {view === "settings" && <TvSettings library={library} blocked={overlay} onSettings={setSettings} />}
    <button className="tv-menu-trigger" data-open-menu type="button" aria-label="打开菜单" title="菜单 · M" onClick={onMenu}>
      <TvIcon name="search" />
    </button>
    {menu && <SearchDialog view={view} library={library} recent={recent} onClose={() => setMenu(false)} onRoute={route}
      onMovie={(source, info) => void openMovie(source, info)} onResume={entry => openStoredFilm(entry.item)}
      onTrack={(track, queue) => openMusic(track, queue)} />}
    {settings && <SourceDialog initialTab={settings} library={library} saved={saved} pending={pending}
      onChange={changeLibrary} onRemoveCache={removeCache} onPlayCache={playCache} onClose={() => setSettings(undefined)} />}
    {lineMenu && <Dialog title="播放线路与来源" className="tv-lines-dialog" onClose={() => setLineMenu(false)}>
      <div className="tv-options">
        {film?.details.lines.map((line, index) => <button key={line.id} type="button" aria-current={index === film.line ? "true" : undefined}
          onClick={() => { setLineMenu(false); selectEpisode(film.sourceId, film.details, index, 0, false); }}>{line.label}</button>)}
        <button type="button" onClick={() => route("settings")}>影视来源…</button>
      </div>
    </Dialog>}
    {message && <div className="tv-toast" role="status">{message}</div>}
  </div>;
}

const fonts = document.createElement("link");
fonts.rel = "stylesheet";
fonts.href = "/fonts/styles.css";
document.head.appendChild(fonts);
createRoot(document.getElementById("root")!).render(<App />);
