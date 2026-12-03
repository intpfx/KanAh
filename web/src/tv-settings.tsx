import { useEffect, useRef } from "react";
import type { Library } from "./content";
import { defaultMovieSource } from "./library";
import type { SourceTab } from "./settings";

export function TvSettings({ library, blocked, onSettings }: {
  library: Library; blocked: boolean; onSettings: (tab: SourceTab) => void;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const source = defaultMovieSource(library);
  useEffect(() => {
    if (!blocked) grid.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [blocked]);
  const rows: { id: string; title: string; subtitle: string; tab: SourceTab }[] = [
    ...library.sources.map(entry => ({
      id: entry.id, title: entry.name, subtitle: entry.id === source.id ? "内置 · 可搜索" : entry.searchable === false ? "此来源不可原生浏览" : "可搜索",
      tab: "vod" as const,
    })),
    { id: "vod-add", title: "添加自定义来源", subtitle: "填写名称与 MacCMS JSON 采集地址", tab: "vod" },
    { id: "music-add", title: "歌曲链接", subtitle: "添加音频或 LRC 歌词", tab: "music" },
    { id: "cache", title: "缓存管理", subtitle: "查看已保存的剧集和歌曲", tab: "cache" },
  ];
  return <main className="tv-scene tv-settings" aria-label="设置">
    <div className="tv-settings-body">
      <p className="tv-settings-brand">看啊</p>
      <h1>影视来源</h1>
      <p className="tv-settings-caption">来源用于流媒体搜索与播放。</p>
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
        {rows.map(row => <button type="button" key={row.id} onClick={() => onSettings(row.tab)}>
          <strong>{row.title}</strong><span>{row.subtitle}</span>
        </button>)}
      </div>
    </div>
  </main>;
}
