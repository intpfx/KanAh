import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { localMovies, matches, type Library, type MovieInfo, type Track } from "./content";
import { movieCatalog, searchTracks, type Progress, type View } from "./library";
import { CircleX, Search, X } from "lucide-react";
import { GlassPane, useDialogViewport } from "./glass";
import { TvIcon } from "./tv-chrome";

type MovieMatch = { sourceId: string; subtitle: string; movie: MovieInfo; progress?: Progress };
const destinations = [["settings", "设置"], ["vod", "影视"], ["music", "音乐"]] as const;

export function SearchDialog({ view, library, recent, onClose, onRoute, onMovie, onResume, onTrack }: {
  view: View; library: Library; recent: Progress[]; onClose: () => void;
  onRoute: (view: View) => void; onMovie: (id: string, movie: MovieInfo) => void;
  onResume: (progress: Progress) => void; onTrack: (track: Track, queue: Track[]) => void;
}) {
  const root = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const nav = useRef<HTMLDivElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const [typed, setTyped] = useState("");
  const [composing, setComposing] = useState(false);
  useDialogViewport();
  const [movies, setMovies] = useState<MovieMatch[]>([]);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [status, setStatus] = useState("");
  const query = typed.trim();
  const enabled = view === "vod" || view === "music";

  useLayoutEffect(() => {
    const dialog = root.current;
    if (!dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.showModal();
    lastFocus.current = input.current ?? nav.current?.querySelector('[aria-current="page"]') ?? null;
    lastFocus.current?.focus();
    return () => {
      dialog.close();
      previous?.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    setMovies([]);
    setTracks([]);
    setStatus("");
    if (results.current) results.current.scrollTop = 0;
    if (!query || !enabled || composing) return;
    const abort = new AbortController();
    setStatus("正在搜索…");
    const timer = setTimeout(async () => {
      if (view === "vod") {
        const local = library.movies.filter(movie => matches(query, movie.title)).slice(0, 12)
          .map(movie => ({ sourceId: localMovies, subtitle: "视频链接", movie }));
        setMovies(local);
        const sources = library.sources.filter(source => source.searchable !== false);
        const failed: string[] = [];
        let count = local.length;
        for (let start = 0; start < sources.length && !abort.signal.aborted; start += 4) {
          const batch = sources.slice(start, start + 4);
          await Promise.all(batch.map(async source => {
            try {
              const result = await movieCatalog(source, query, "", 1, abort.signal);
              if (abort.signal.aborted) return;
              const entries = result.items.slice(0, 12).map(movie => ({
                sourceId: source.id, movie, subtitle: [source.name, movie.year, movie.remarks].filter(Boolean).join(" · "),
              }));
              count += entries.length;
              setMovies(previous => [...previous, ...entries]);
            } catch { failed.push(source.name); }
          }));
          if (abort.signal.aborted) return;
        }
        setStatus(failed.length ? "暂不可用：" + failed.join("、") : count ? "" : "未找到影视");
      } else {
        const local = library.tracks.filter(track => matches(query, track.title, track.artist));
        setTracks(local);
        try {
          const result = await searchTracks(query, 1, abort.signal);
          if (abort.signal.aborted) return;
          const found = [...local, ...result.tracks].slice(0, 12);
          setTracks(found);
          setStatus(found.length ? "" : "未找到歌曲");
        } catch (error) {
          if (!abort.signal.aborted) {
            setTracks(local);
            setStatus(error instanceof Error ? error.message : "音乐搜索暂不可用");
          }
        }
      }
    }, 250);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [query, view, enabled, library, composing]);

  function key(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing) return;
    const element = event.target as HTMLElement;
    const buttons = Array.from(nav.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
    const rows = Array.from(results.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
    const toolbar = input.current ? [input.current, ...buttons] : buttons;
    const position = toolbar.indexOf(element as HTMLButtonElement);
    const row = rows.indexOf(element as HTMLButtonElement);
    let next: HTMLElement | null | undefined;
    if (position >= 0) {
      if (event.key === "ArrowDown") next = rows[0];
      if (element === input.current && event.key === "ArrowRight" &&
        input.current?.selectionStart === typed.length && input.current.selectionEnd === typed.length) next = buttons[0];
      if (element !== input.current) {
        if (event.key === "ArrowLeft") next = toolbar[position - 1];
        if (event.key === "ArrowRight") next = toolbar[position + 1];
      }
    } else if (row >= 0) {
      if (event.key === "ArrowDown") next = rows[row + 1];
      if (event.key === "ArrowUp") next = rows[row - 1] ?? lastFocus.current;
      if (event.key === "ArrowLeft") next = nav.current?.querySelector('[aria-current="page"]');
    }
    if (next) { event.preventDefault(); next.focus(); }
  }

  const history: MovieMatch[] = view === "vod" && !query
    ? recent.flatMap(progress => {
      const ref = progress.item.movie;
      if (!ref) return [];
      return [{
        sourceId: ref.sourceId,
        movie: { id: ref.id, title: progress.item.title, poster: progress.item.poster || "", description: "", year: "", remarks: "" },
        subtitle: [progress.item.subtitle, library.sources.find(source => source.id === ref.sourceId)?.name].filter(Boolean).join(" · "),
        progress,
      }];
    }) : [];
  const localLinks: MovieMatch[] = !query && view === "vod"
    ? library.movies.filter(movie => !history.some(item => item.sourceId === localMovies && item.movie.id === movie.id))
      .map(movie => ({ movie, sourceId: localMovies, subtitle: "视频链接" })) : [];
  const visibleMovies = query ? movies : [...history, ...localLinks];
  const visibleTracks = !query && view === "music" ? library.tracks : tracks;
  const hasResults = !!(visibleMovies.length || visibleTracks.length || status);

  return <dialog ref={root} className="tv-menu-modal" aria-label="全局搜索"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    onKeyDown={key}>
    <div data-glass-host="" className={"tv-menu-surface " + (enabled ? "has-search" : "")}
      data-expanded={hasResults}>
      <GlassPane expanded={hasResults} />
      <div className="tv-menu-toolbar">
        {enabled && <form className="tv-search-form" onSubmit={event => {
          event.preventDefault();
          if (!composing) {
            input.current?.blur();
            results.current?.querySelector("button")?.focus({ preventScroll: true });
          }
        }}>
          <Search size={21} aria-hidden="true" />
          <input ref={input} type="search" aria-label={view === "vod" ? "搜索影视" : "搜索歌曲或歌手"}
            placeholder={view === "vod" ? "搜索影视" : "搜索歌曲或歌手"}
            autoComplete="off" autoCapitalize="none" enterKeyHint="search" spellCheck={false}
            onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
            value={typed} maxLength={120} onChange={event => setTyped(event.target.value)}
            onFocus={event => lastFocus.current = event.currentTarget} />
          {typed && <button type="button" className="search-clear" aria-label="清空搜索" onClick={() => {
            setTyped("");
            input.current?.focus();
          }}><CircleX size={19} /></button>}
        </form>}
        <div className="tv-menu-nav" ref={nav} aria-label="页面">
          {destinations.map(([id, label]) => <button type="button" key={id} aria-current={view === id ? "page" : undefined}
            aria-label={label} title={label} onFocus={event => lastFocus.current = event.currentTarget}
            onClick={() => { onClose(); onRoute(id); }}><TvIcon name={id} /><span>{label}</span></button>)}
        </div>
        <button className="search-close" type="button" aria-label="关闭搜索" onClick={onClose}><X size={21} /></button>
      </div>
      {enabled && <div className={"tv-menu-expansion " + (hasResults ? "expanded" : "")} inert={!hasResults}>
        <div className="tv-result-panel">
          <div className="tv-results" ref={results}>
            {history.length > 0 && <h2>最近观看</h2>}
            {visibleMovies.map(({ sourceId, movie, subtitle, progress }, index) =>
              <Fragment key={progress?.item.key || sourceId + ":" + movie.id}>
                {!query && index === history.length && <h2>视频链接</h2>}
                <Result title={movie.title} subtitle={subtitle} picture={movie.poster} film onClick={() => {
                  onClose();
                  if (progress) onResume(progress); else onMovie(sourceId, movie);
                }} />
              </Fragment>)}
            {!query && visibleTracks.length > 0 && <h2>歌曲链接</h2>}
            {visibleTracks.map(track => <Result key={track.id} title={track.title} subtitle={track.artist}
              picture={track.cover} onClick={() => { onClose(); onTrack(track, visibleTracks); }} />)}
            {status && <p className="tv-search-status" role="status">{status}</p>}
          </div>
        </div>
      </div>}
    </div>
  </dialog>;
}

function Result({ title, subtitle, picture, film, onClick }: {
  title: string; subtitle: string; picture?: string; film?: boolean; onClick: () => void;
}) {
  const [loaded, setLoaded] = useState("");
  return <button type="button" className={"tv-result " + (film ? "film" : "")} onClick={onClick}>
    <span className="tv-result-art">
      {(!picture || picture !== loaded) && <TvIcon name={film ? "film-result" : "music-result"} />}
      {picture && <img src={picture} alt="" referrerPolicy="no-referrer" loading="lazy"
        className={picture === loaded ? "loaded" : ""} onLoad={() => setLoaded(picture)} />}
    </span>
    <span className="tv-result-text"><strong>{title}</strong>{subtitle && <span>{subtitle}</span>}</span>
  </button>;
}
