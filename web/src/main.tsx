import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  localMovies, parseLyrics,
  type Library, type MovieDetails, type MovieInfo, type Track, type TrackAssets,
} from "./content";
import {
  api, defaultMovieSource, durableItem, episodeItem, getLibrary, getView, localTracks,
  mirrorPlayback, movieDetails, movieLanding, musicKey, playbackPath, readLocal, refreshDownload, saveLocal, savePreference,
  searchTracks, trackAssets, trackItem, withBuiltinSources, withSavedPlayback, type CacheInfo, type MediaItem,
  type Progress, type SavedMedia, type View,
} from "./library";
import { browserCacheInfo, browserCacheProgress, cachePrefix, deleteBrowserCache, hasCacheWorker, prepareCacheWorker, saveInBrowser } from "./browser-cache";
import type { CacheProgress } from "./cache-progress";
import { TouchNav, useMediaQuery } from "./glass";
import { equivalentEpisode, toggleFullscreen } from "./playback-ui";
import { CacheCastDialog, EpisodeGrid } from "./playback-controls";
import { SearchDialog } from "./search";
import { SourceDialog, type SourceTab } from "./settings";
import type { ChromeRow } from "./tv-chrome";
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
  mirrorId?: string;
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
  const compact = useMediaQuery("(max-width: 760px), (pointer: coarse), (hover: none) and (max-width: 1100px)");
  const [view, setView] = useState<View>(getView);
  const viewRef = useRef(view);
  const [library, setLibrary] = useState(getLibrary);
  const libraryRef = useRef(library);
  const [film, setFilm] = useState<FilmSession | null>(null);
  const [music, setMusic] = useState<MusicSession | null>(null);
  const [vodState, setVodState] = useState({ busy: "", error: "" });
  const [musicState, setMusicState] = useState({ busy: "", error: "" });
  const retryMovie = useRef<(() => void) | undefined>(undefined);
  const vodRequest = useRef<AbortController | undefined>(undefined);
  const musicRequest = useRef<AbortController | undefined>(undefined);
  const [progress, setProgress] = useState(() => recoverRecords<Progress>("progress"));
  const progressRef = useRef(progress);
  const [cacheMode, setCacheMode] = useState<"browser" | "server" | undefined>(() => hasCacheWorker() ? "browser" : undefined);
  const cacheEnabled = !!cacheMode;
  const [transfers, setTransfers] = useState<Record<string, CacheProgress>>({});
  const downloads = useRef(new Map<string, AbortController>());
  const [saved, setSaved] = useState(() => recoverRecords<SavedMedia>("saved"));
  const savedRef = useRef(saved);
  const pending = useMemo(() => new Set(Object.keys(transfers)), [transfers]);
  const activeSaves = useRef(new Set<string>());
  const [menu, setMenu] = useState(false);
  const [settings, setSettings] = useState<SourceTab>();
  const [panel, setPanel] = useState<"lines" | "episodes" | { castId: string }>();
  const [message, setMessage] = useState("");
  const [cacheError, setCacheError] = useState("");
  const scene = useRef<SceneHandle>(null);
  const opened = useRef(new Set<View>());
  const overlay = menu || Boolean(settings || panel);
  const mirror = !!film?.mirrorId && view === "vod";
  const keyboardState = useRef({ overlay, view, mirror });
  keyboardState.current = { overlay, view, mirror };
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
      setFilm(value => value && { ...value, mirrorId: undefined, autoPlay: false });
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
    setPanel(undefined);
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
      route(getView());
    };
    const keyDown = (event: KeyboardEvent) => {
      const state = keyboardState.current;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const typing = !!target?.closest('input:not([type="range"]), textarea, select, [contenteditable]');
      if (event.isComposing || event.defaultPrevented) return;
      const toggleMenu = event.key === "ContextMenu" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")
        || (!typing && !event.metaKey && !event.ctrlKey && (event.key.toLowerCase() === "m" || event.key === "/"));
      if (state.mirror && (toggleMenu || ["l", "c"].includes(event.key.toLowerCase()))) return;
      if (toggleMenu) {
        event.preventDefault();
        if (event.repeat) return;
        removeKeyPress();
        setSettings(undefined);
        setPanel(undefined);
        setMenu(value => !value);
        return;
      }
      if (state.overlay || typing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() === "f") {
        event.preventDefault();
        void toggleFullscreen().catch(() => setMessage("当前浏览器不支持全屏。"));
        return;
      }
      if (state.view === "settings") {
        if (event.key === "Escape") { event.preventDefault(); setMenu(true); }
        return;
      }
      if ((target?.matches('input[type="range"]') && event.key.startsWith("Arrow")) ||
        target?.closest('[role="radiogroup"]') ||
        ((event.key === "Enter" || event.key === " ") && target?.closest("button:not([data-stage],.tv-row,.tv-lyric), a"))) return;
      const direction = directions[event.key as keyof typeof directions];
      if (direction) {
        event.preventDefault();
        scene.current?.move(direction);
      } else if (event.key === "Escape" || event.key === "Backspace") {
        event.preventDefault();
        scene.current?.back();
      } else if (event.key.toLowerCase() === "l" && state.view === "vod") {
        event.preventDefault();
        setPanel("lines");
      } else if (event.key.toLowerCase() === "c") {
        event.preventDefault();
        if (!event.repeat) scene.current?.longConfirm();
      } else if (event.key === " " || event.key === "MediaPlayPause") {
        event.preventDefault();
        if (!event.repeat) scene.current?.toggle();
      } else if (event.key === "Enter") {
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
    const next = update(recoverRecords<SavedMedia>("saved"));
    saveLocal("saved", next);
    savedRef.current = next;
    setSaved(next);
  }

  function completeSaved(entry: SavedMedia, info: CacheInfo) {
    const key = entry.item.key;
    writeSaved(previous => {
      if (info.id !== entry.id || previous[key]?.id !== entry.id) throw new Error("缓存项目已变更。");
      return { ...previous, [key]: { ...entry, ...info, failure: undefined } };
    });
  }

  async function failedDownload(entry: SavedMedia, message: string) {
    const key = entry.item.key;
    const progress = await browserCacheProgress(entry.id).catch(() => undefined);
    writeSaved(previous => previous[key]?.id === entry.id && !previous[key].path
      ? { ...previous, [key]: { ...entry, failure: { message, progress } } } : previous);
  }

  function forgetSaved(entry: SavedMedia) {
    writeSaved(previous => {
      const next = { ...previous };
      if (next[entry.item.key]?.id === entry.id) delete next[entry.item.key];
      return next;
    });
  }

  function transfer(key: string, progress?: CacheProgress) {
    setTransfers(previous => {
      if (progress) return { ...previous, [key]: progress };
      if (!(key in previous)) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }

  // Local Bun downloads continue on the server across a reload. Poll only
  // unfinished jobs, including the ones just started by this page.
  useEffect(() => {
    if (cacheMode !== "server") return;
    const entries = Object.values(saved).filter(entry => !entry.browser && !entry.path);
    if (!entries.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      for (const entry of entries) {
        const key = entry.item.key;
        if (signal.aborted) return;
        try {
          const response = await fetch("/api/cache/" + entry.id, { signal });
          const result = await response.json();
          if (signal.aborted || savedRef.current[key]?.id !== entry.id || savedRef.current[key]?.path) continue;
          if (response.status === 202) transfer(key, result.progress ?? { bytes: 0, phase: "preparing" });
          else if (!activeSaves.current.has(key) && (response.status === 404 || response.status === 200)) {
            if (response.status === 404) forgetSaved(entry);
            else completeSaved(entry, result);
            transfer(key);
          }
        } catch { /* A temporary outage must not discard a server download. */ }
      }
      if (!signal.aborted) timer = setTimeout(poll, 750);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [cacheMode, saved]);

  useEffect(() => {
    const abort = new AbortController();
    const reconcile = async (entries: SavedMedia[]) => {
      for (let index = 0; index < entries.length && !abort.signal.aborted; index += 8) {
        await Promise.all(entries.slice(index, index + 8).map(async entry => {
          try {
            const response = await fetch("/api/cache/" + entry.id, { signal: abort.signal });
            if (abort.signal.aborted || activeSaves.current.has(entry.item.key) || savedRef.current[entry.item.key]?.id !== entry.id) return;
            if (response.status === 404) forgetSaved(entry);
          } catch { /* Keep local references when the service is temporarily unavailable. */ }
        }));
      }
    };
    async function restoreBrowserCache() {
      for (const entry of Object.values(savedRef.current)) {
        if (!entry.browser || abort.signal.aborted) continue;
        const key = entry.item.key;
        const recover = async () => {
          const info = await browserCacheInfo(entry.id);
          if (abort.signal.aborted || activeSaves.current.has(key) || savedRef.current[key]?.id !== entry.id) return;
          if (!info && entry.path) {
            await deleteBrowserCache(entry.id);
            forgetSaved(entry);
          } else if (!info) {
            await failedDownload(entry, entry.failure?.message ?? "上次缓存已中断，点重试继续。");
          } else if (!entry.path) {
            completeSaved(entry, info);
          }
        };
        try {
          if (navigator.locks) await navigator.locks.request("kanah-cache:" + key, { ifAvailable: true },
            async lock => { if (lock) await recover(); });
          else await recover();
        } catch { /* Keep the index if storage is temporarily unavailable. */ }
      }
    }
    async function setupCache() {
      const capabilities = await api<{ mediaCache: boolean; browserCache: boolean }>("/api/capabilities",
        { signal: abort.signal }).catch(() => undefined);
      if (abort.signal.aborted) return;
      if (capabilities?.mediaCache) {
        setCacheMode("server");
        return reconcile(Object.values(savedRef.current).filter(entry => !entry.browser && !!entry.path));
      }
      if (capabilities?.browserCache || hasCacheWorker()) {
        setCacheMode("browser");
        try {
          await prepareCacheWorker();
          if (!abort.signal.aborted) await restoreBrowserCache();
        } catch (e) {
          if (!abort.signal.aborted) setMessage(errorText(e, "浏览器无法启用离线缓存。"));
        }
      }
    }
    function syncTabs(event: StorageEvent) {
      if (event.key && event.key !== "kanah-web:v1:saved") return;
      const entries = recoverRecords<SavedMedia>("saved");
      savedRef.current = entries;
      setSaved(entries);
      setTransfers(current => Object.fromEntries(Object.entries(current).filter(([key]) =>
        activeSaves.current.has(key) || (entries[key] && !entries[key].path))));
    }
    window.addEventListener("storage", syncTabs);
    void setupCache();
    return () => {
      window.removeEventListener("storage", syncTabs);
      abort.abort();
    };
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
    retryMovie.current = () => void openMovie(sourceId, summary, autoPlay, requested);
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
    retryMovie.current = undefined;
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
      if (request.signal.aborted) return;
      const cached = Object.values(savedRef.current).reverse().find(entry => entry.item.movie && entry.path);
      if (cached) {
        setMessage("片库暂时无法连接，已打开缓存。");
        openStoredFilm(cached.item, false);
      } else setVodState({ busy: "", error: errorText(error, "影视来源暂不可用。") });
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
    const displayCover = extras?.browser ? assets.cover : assets.cover ? await playbackPath({ url: assets.cover }, request.signal).catch(() => assets.cover) : "";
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
      if (!results.length) throw new Error("暂无可播放歌曲，请搜索歌名或歌手。");
      const selected = results[Math.floor(Math.random() * results.length)];
      await prepareMusic(selected, results, false, request);
    });
  }

  useEffect(() => {
    if (opened.current.has(view)) return;
    opened.current.add(view);
    if (view === "vod") {
      const entry = Object.values(progressRef.current).filter(entry => entry.item.kind === "vod" && !entry.finished)
        .sort((a, b) => b.updated - a.updated)[0];
      const offline = !navigator.onLine && Object.values(savedRef.current).reverse().find(saved => saved.item.movie && saved.path);
      if (entry && (!offline || savedRef.current[entry.item.key]?.path)) openStoredFilm(entry.item, false);
      else if (offline) openStoredFilm(offline.item, false);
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

  async function saveCache(item: MediaItem, assets?: TrackAssets, retryId?: string) {
    const existing = savedRef.current[item.key];
    if (existing?.path || pending.has(item.key) || activeSaves.current.has(item.key)) { setSettings("cache"); return; }
    const stream = item.streams[0];
    if (!stream && !retryId) return;
    setCacheError("");
    const showFailure = (error: unknown) => {
      const detail = errorText(error, "无法缓存当前媒体。");
      setCacheError(item.title + " · " + detail);
      setMessage(detail);
    };
    if (cacheMode === "browser" || retryId) {
      const key = item.key;
      const download = async () => {
        if (downloads.current.size >= 2) { setMessage("正在缓存两个项目，请稍后再试。"); return; }
        const prior = recoverRecords<SavedMedia>("saved")[key];
        if (prior?.path || (retryId && prior?.id !== retryId)) { setSettings("cache"); return; }
        let entry: SavedMedia = {
          browser: true, id: prior?.browser ? prior.id : crypto.randomUUID(), item: durableItem(item),
          lyric: assets?.lyric, translation: assets?.translation,
        };
        const controller = new AbortController();
        downloads.current.set(key, controller);
        activeSaves.current.add(key);
        transfer(key, { bytes: 0, ...prior?.failure?.progress, phase: "preparing" });
        try {
          writeSaved(value => ({ ...value, [key]: entry }));
          setMessage(hasCacheWorker() ? "正在缓存，请保持页面打开。" : "正在准备离线组件，请保持页面打开。");
          await prepareCacheWorker();
          controller.signal.throwIfAborted();
          if (prior?.browser) {
            const complete = await browserCacheInfo(entry.id);
            if (complete) { completeSaved(entry, complete); return; }
          }
          let source = stream;
          if (retryId) {
            const fresh = await refreshDownload(libraryRef.current, item, controller.signal);
            entry = { ...entry, item: durableItem(fresh.item), lyric: fresh.assets?.lyric, translation: fresh.assets?.translation };
            source = fresh.item.streams[0];
          }
          const info = await saveInBrowser(entry.id, source, () => playbackPath(source, controller.signal),
            controller.signal, next => transfer(key, next));
          completeSaved(entry, info);
          setMessage("已缓存 " + item.title);
        } catch (error) {
          if (controller.signal.aborted) {
            await deleteBrowserCache(entry.id).catch(() => {});
            try { forgetSaved(entry); } catch { /* Reconciled at next startup. */ }
            setMessage("已取消缓存。");
          } else {
            const detail = errorText(error, "无法缓存当前媒体，请重试。");
            const safe = detail.length <= 180 && !detail.includes("://") ? detail : "媒体读取失败，请重试。";
            try {
              await failedDownload(entry, safe);
              setMessage(safe + " 可在缓存管理中重试。");
            } catch { showFailure(error); }
          }
        } finally {
          downloads.current.delete(key);
          activeSaves.current.delete(key);
          transfer(key);
        }
      };
      if (!navigator.locks) return download();
      return navigator.locks.request("kanah-cache:" + key, { ifAvailable: true }, async lock => {
        if (lock) await download();
        else setMessage("另一个页面正在缓存此项目。");
      });
    }
    const entry = existing || {
      id: crypto.randomUUID(), item: durableItem(item), lyric: assets?.lyric, translation: assets?.translation,
    };
    activeSaves.current.add(item.key);
    transfer(item.key, { bytes: 0, phase: "preparing" });
    try {
      writeSaved(value => ({ ...value, [item.key]: entry }));
      const path = await playbackPath(stream);
      const info = await api<CacheInfo>("/api/cache", { data: { id: entry.id, path } });
      completeSaved(entry, info);
      setMessage("已缓存 " + item.title);
    } catch (error) {
      try {
        const response = await fetch("/api/cache/" + entry.id);
        if (response.status === 404) forgetSaved(entry);
        if (response.status === 200) {
          const info = await response.json() as CacheInfo;
          completeSaved(entry, info);
          setMessage("已缓存 " + item.title);
          return;
        }
      } catch { /* Keep the ID for reconciliation. */ }
      showFailure(error);
    } finally {
      activeSaves.current.delete(item.key);
      transfer(item.key);
    }
  }

  async function removeCache(entry: SavedMedia) {
    if (entry.browser) {
      if (!entry.path && navigator.locks) {
        await navigator.locks.request("kanah-cache:" + entry.item.key, { ifAvailable: true }, async lock => {
          if (!lock) throw new Error("请先在缓存发起页取消任务。");
          await deleteBrowserCache(entry.id);
        });
      } else await deleteBrowserCache(entry.id);
    } else await api("/api/cache/" + entry.id, { method: "DELETE" });
    forgetSaved(entry);
    if (!mirror && entry.path && film?.playable.streams[0]?.url === entry.path) {
      if (film.item.streams.length) {
        setFilm({ ...film, playable: film.item, startAt: resumeAt(film.item.key), autoPlay: false });
      } else {
        vodRequest.current?.abort();
        setFilm(null);
        opened.current.delete("vod");
        if (viewRef.current === "vod") void loadFilmLanding();
      }
    }
    if (entry.path && music?.playable.streams[0]?.url === entry.path && entry.item.track) {
      const track = localTracks(libraryRef.current).find(item => item.id === entry.item.track?.id) || entry.item.track;
      if (viewRef.current === "music") openMusic(track, [track], false);
      else { setMusic(null); opened.current.delete("music"); }
    }
    setMessage("已删除 " + entry.item.title + " 的缓存");
  }

  function playCache(entry: SavedMedia) {
    if (entry.item.kind === "vod") openStoredFilm(entry.item);
    else if (entry.item.track) openMusic(entry.item.track);
  }

  function cacheState(key: string): ChromeRow["cache"] {
    return saved[key]?.path ? "saved" : pending.has(key) ? "saving" : saved[key]?.failure ? "failed" : undefined;
  }

  const cachedVideo = film ? saved[film.item.key] : undefined;
  const playbackUrl = film?.playable.streams[0]?.url;
  // Another tab can remove the file while the player still has buffered data.
  // Exiting mirror mode must not silently reload the source or a stale URL.
  const lostCache = (mirror && cachedVideo?.id !== film?.mirrorId) ||
    ((playbackUrl?.startsWith(cachePrefix) || playbackUrl?.startsWith("/api/cache/")) && cachedVideo?.path !== playbackUrl);
  function chooseCast(route: "mirror" | "public") {
    setPanel(undefined);
    const entry = film && savedRef.current[film.item.key];
    if (!film || !entry?.path || typeof panel !== "object" || panel.castId !== entry.id) {
      setMessage("缓存已变更，请重新选择。");
      return;
    }
    if (route === "public") return scene.current?.startRelay();
    const playable = mirrorPlayback(film.item, entry);
    if (!playable) return setMessage("无法读取本机缓存，请重新缓存。");
    vodRequest.current?.abort();
    vodRequest.current = undefined;
    setVodState({ busy: "", error: "" });
    setFilm({ ...film, playable, mirrorId: entry.id, startAt: scene.current?.position() ?? 0, autoPlay: true });
    setMessage("请在控制中心打开「屏幕镜像」，选择电视。");
  }

  function exitMirror() {
    setFilm(value => value && { ...value, mirrorId: undefined });
    setMessage("如已连接电视，请在控制中心停止镜像。");
  }

  const filmEpisodes = film?.details.lines[film.line]?.episodes ?? [];
  const rows: ChromeRow[] = film ? filmEpisodes.map((episode, index) => {
    const item = episodeItem(library, film.details, film.sourceId, film.line, index);
    const watched = progress[item.key];
    return {
      id: episode.id, title: episode.label,
      progress: watched?.duration ? Math.max(0, Math.min(watched.position / watched.duration, 1)) : 0,
      cache: cacheState(item.key),
    };
  }) : [];
  const onMenu = () => setMenu(true);
  const pickEpisode = (index: number) => {
    setPanel(undefined);
    if (film && filmEpisodes[index]) selectEpisode(film.sourceId, film.details, film.line, index, true);
  };
  const fullscreen = () => void toggleFullscreen().catch(() => setMessage("当前浏览器不支持全屏。"));
  const openLines = () => setPanel("lines");

  return <div className="tv-app" data-compact={compact} onContextMenu={event => {
    if (mirror || overlay || compact || (event.target instanceof HTMLElement && event.target.closest("input,textarea"))) return;
    event.preventDefault();
    onMenu();
  }}>
    {view === "vod" && <TvScene kind="vod" handle={scene} compact={compact}
      onFullscreen={fullscreen} onLines={openLines} onEpisodes={() => setPanel("episodes")}
      openCache={cacheEnabled ? () => setSettings("cache") : undefined}
      cachedVideo={cachedVideo} cacheProgress={film ? transfers[film.item.key] : undefined}
      onCastOptions={entry => setPanel({ castId: entry.id })}
      onExitMirror={mirror ? exitMirror : undefined}
      lineName={film?.details.lines[film.line]?.label}
      description={film?.details.description} year={film?.details.year}
      menuOpen={overlay} onMenu={onMenu}
      title={film?.item.title} rows={mirror ? [] : rows} selected={film?.episode} item={lostCache ? undefined : film?.playable}
      startAt={film ? (film.autoPlay ? film.startAt : resumeAt(film.item.key)) : undefined}
      autoPlay={film?.autoPlay} status={vodState.busy} error={lostCache
        ? mirror ? "本机缓存已移除，请退出镜像模式。" : "缓存已移除，重试将从片源播放。"
        : vodState.error}
      onRetry={lostCache && film ? () => openStoredFilm(film.item) : retryMovie.current ?? (() => void loadFilmLanding())}
      onPosition={film && ((time, duration, end) => remember(film.item, time, duration, end)) || undefined}
      onSelect={pickEpisode}
      onLong={cacheEnabled && film ? index => {
        if (!filmEpisodes[index]) { setSettings("cache"); return; }
        void saveCache(episodeItem(library, film.details, film.sourceId, film.line, index));
      } : undefined}
      onEnded={!mirror && typeof panel !== "object" && film && film.episode + 1 < filmEpisodes.length
        ? () => selectEpisode(film.sourceId, film.details, film.line, film.episode + 1, true) : undefined} />}
    {view === "music" && <TvScene kind="music" handle={scene} compact={compact} menuOpen={overlay} onMenu={onMenu}
      openCache={cacheEnabled ? () => setSettings("cache") : undefined}
      cache={music ? cacheState(music.item.key) : undefined} cacheProgress={music ? transfers[music.item.key] : undefined}
      title={music?.track.title} subtitle={music?.track.artist} cover={music?.displayCover} lyrics={lyrics}
      item={music?.playable} startAt={music ? (music.autoPlay ? music.startAt : resumeAt(music.item.key)) : undefined}
      autoPlay={music?.autoPlay} status={musicState.busy} error={musicState.error}
      onRetry={() => music ? openMusic(music.track, music.queue) : loadMusicLanding()}
      onLong={cacheEnabled && music ? () => void saveCache(music.item, music.assets) : undefined}
      onPosition={music ? (time, duration, end) => remember(music.item, time, duration, end) : undefined}
      onEnded={music ? () => {
        const index = music.queue.findIndex(track => track.id === music.track.id);
        if (index >= 0 && index + 1 < music.queue.length) openMusic(music.queue[index + 1], music.queue);
      } : undefined} />}
    {view === "settings" && <TvSettings cacheEnabled={cacheEnabled} library={library} blocked={overlay} onSettings={setSettings} />}
    {compact && <TouchNav view={view} onRoute={route} />}
    {!compact && view === "settings" && <button type="button" className="settings-menu" onClick={onMenu}>切换页面</button>}
    {menu && <SearchDialog view={view} library={library} recent={recent} onClose={() => setMenu(false)} onRoute={route}
      onMovie={(source, info) => void openMovie(source, info)} onResume={entry => openStoredFilm(entry.item)}
      onTrack={(track, queue) => openMusic(track, queue)} />}
    {settings && <SourceDialog cacheEnabled={cacheEnabled} initialTab={settings} library={library} saved={saved} pending={pending}
      browserCache={cacheMode === "browser"} transfers={transfers} cancellable={new Set(downloads.current.keys())} cacheError={cacheError}
      onCancel={key => downloads.current.get(key)?.abort()}
      onRetryCache={entry => void saveCache(entry.item, undefined, entry.id)}
      onChange={changeLibrary} onRemoveCache={removeCache} onPlayCache={playCache} onClose={() => { setSettings(undefined); setCacheError(""); }} />}
    {panel === "episodes" && <Dialog title="选集" onClose={() => setPanel(undefined)}>
      <EpisodeGrid rows={rows} selected={film?.episode ?? 0} onPick={pickEpisode} />
    </Dialog>}
    {typeof panel === "object" && <CacheCastDialog onClose={() => setPanel(undefined)}
      onMirror={() => chooseCast("mirror")} onRelay={cachedVideo?.browser ? () => chooseCast("public") : undefined} />}
    {panel === "lines" && <Dialog title="播放线路与来源" className="tv-lines-dialog" onClose={() => setPanel(undefined)}>
      <div className="tv-options">
        {film?.details.lines.map((line, index) => <button key={line.id} type="button" aria-current={index === film.line ? "true" : undefined}
          disabled={!line.episodes.length} onClick={() => {
            setPanel(undefined);
            if (index === film.line) return;
            const next = equivalentEpisode(film.details.lines[film.line], film.episode, line);
            if (next !== undefined) selectEpisode(film.sourceId, film.details, index, next, false);
          }}>{line.label}</button>)}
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
