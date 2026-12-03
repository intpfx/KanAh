import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { localMovies, matches, type Library, type MovieInfo, type Track } from "./content";
import { movieCatalog, searchTracks, type Progress, type View } from "./library";
import { TvIcon } from "./tv-chrome";

type MovieMatch = { sourceId: string; subtitle: string; movie: MovieInfo; progress?: Progress };
const destinations = [["settings", "设置"], ["vod", "流媒体"], ["music", "音乐"]] as const;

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
  const [movies, setMovies] = useState<MovieMatch[]>([]);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [status, setStatus] = useState("");
  const query = typed.trim();
  const enabled = view === "vod" || view === "music";

  useEffect(() => {
    const dialog = root.current;
    if (!dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.showModal();
    lastFocus.current = nav.current?.querySelector('[aria-current="page"]') ?? null;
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
    if (!query || !enabled) return;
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
          const found = await Promise.allSettled(batch.map(source => movieCatalog(source, query, "", 1, abort.signal)));
          if (abort.signal.aborted) return;
          const entries = found.flatMap((result, index) => {
            const source = batch[index];
            if (result.status === "rejected") { failed.push(source.name); return []; }
            return result.value.items.slice(0, 12).map(movie => ({
              sourceId: source.id, movie, subtitle: [source.name, movie.year, movie.remarks].filter(Boolean).join(" · "),
            }));
          });
          count += entries.length;
          setMovies(previous => [...previous, ...entries]);
        }
        setStatus(failed.length ? "暂不可用：" + failed.join("、") : count ? "" : "未找到影视");
      } else {
        const local = library.tracks.filter(track => matches(query, track.title, track.artist));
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
  }, [query, view, enabled, library]);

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
  const visibleMovies = query ? movies : history;
  const hasResults = !!(visibleMovies.length || tracks.length || status);

  return <dialog ref={root} className="tv-menu-modal" aria-label="全局搜索"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    onKeyDown={key}>
    <div className={"tv-menu-surface " + (enabled ? "has-search" : "")}>
      <div className="tv-menu-toolbar">
        {enabled && <form className="tv-search-form" onSubmit={event => {
          event.preventDefault();
          results.current?.querySelector("button")?.focus();
        }}>
          <TvIcon name="search" />
          <input ref={input} type="search" aria-label={view === "vod" ? "搜索影视" : "搜索歌曲或歌手"}
            placeholder={view === "vod" ? "搜索影视" : "搜索歌曲或歌手"}
            value={typed} maxLength={120} onChange={event => setTyped(event.target.value)}
            onFocus={event => lastFocus.current = event.currentTarget} />
        </form>}
        <div className="tv-menu-nav" ref={nav} aria-label="页面">
          {destinations.map(([id, label]) => <button type="button" key={id} aria-current={view === id ? "page" : undefined}
            aria-label={label} title={label} onFocus={event => lastFocus.current = event.currentTarget}
            onClick={() => { onClose(); onRoute(id); }}><TvIcon name={id} /></button>)}
        </div>
      </div>
      {enabled && <div className={"tv-menu-expansion " + (hasResults ? "expanded" : "")} inert={!hasResults}>
        <div className="tv-result-panel">
          {history.length > 0 && <h2>最近观看</h2>}
          <div className="tv-results" ref={results}>
            {visibleMovies.map(({ sourceId, movie, subtitle, progress }) =>
              <Result key={progress?.item.key || sourceId + ":" + movie.id} title={movie.title}
                subtitle={subtitle} picture={movie.poster} film onClick={() => {
                  onClose();
                  if (progress) onResume(progress); else onMovie(sourceId, movie);
                }} />)}
            {tracks.map(track => <Result key={track.id} title={track.title} subtitle={track.artist}
              picture={track.cover} onClick={() => { onClose(); onTrack(track, tracks); }} />)}
          </div>
          {status && <p className="tv-search-status" role="status">{status}</p>}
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
