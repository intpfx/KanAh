import { useEffect, useRef } from "react";
import { ChevronRight, Clapperboard, Download, Music2 } from "lucide-react";
import type { Library } from "./content";
import { defaultMovieSource } from "./library";
import type { SourceTab } from "./settings";
import "./settings.css";

export function TvSettings({ library, blocked, cacheEnabled, onSettings }: {
  library: Library; cacheEnabled: boolean; blocked: boolean; onSettings: (tab: SourceTab) => void;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLButtonElement | null>(null);
  const source = defaultMovieSource(library);
  useEffect(() => {
    if (blocked || grid.current?.closest('[data-compact="true"]')) return;
    (focused.current ?? grid.current?.querySelector("button"))?.focus({ preventScroll: true });
  }, [blocked]);
  const films = [
    library.sources.length > 1 ? source.name + " 等 " + library.sources.length + " 个来源" : source.name,
    library.movies.length ? library.movies.length + " 个视频链接" : "",
  ].filter(Boolean).join(" · ");
  const rows = [
    { tab: "vod", icon: Clapperboard, title: "影视来源", subtitle: films },
    { tab: "music", icon: Music2, title: "歌曲链接", subtitle: library.tracks.length
      ? "已添加 " + library.tracks.length + " 首歌曲" : "添加音频链接与 LRC 歌词" },
    { tab: "cache", icon: Download, title: "缓存管理", subtitle: "查看已保存的剧集和歌曲" },
  ] as const;
  return <main className="tv-scene tv-settings" aria-label="设置">
    <div className="tv-settings-body">
      <p className="tv-settings-brand">看啊</p>
      <h1>设置</h1>
      <div className="tv-settings-grid" ref={grid} onKeyDown={event => {
        const buttons = Array.from(grid.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
        const current = buttons.indexOf(event.target as HTMLButtonElement);
        if (current < 0) return;
        const columns = getComputedStyle(grid.current!).gridTemplateColumns.split(/\s+/).length;
        const delta = { ArrowUp: -columns, ArrowDown: columns, ArrowLeft: -1, ArrowRight: 1 }[event.key];
        if (delta === undefined) return;
        const target = buttons[current + delta];
        if (target) { event.preventDefault(); target.focus(); }
      }}>
        {rows.filter(row => cacheEnabled || row.tab !== "cache").map(({ icon: Icon, ...row }) => <button type="button" key={row.tab}
          onFocus={event => { focused.current = event.currentTarget; }} onClick={() => onSettings(row.tab)}>
          <Icon aria-hidden="true" className="settings-icon" size={23} />
          <strong>{row.title}</strong><span>{row.subtitle}</span>
          <ChevronRight aria-hidden="true" className="settings-next" size={18} />
        </button>)}
      </div>
    </div>
  </main>;
}
