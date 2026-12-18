import { useState, type FormEvent } from "react";
import { Clapperboard, Download, FileUp, Music2, Plus, Trash2 } from "lucide-react";
import {
  httpUrl, isHls, parseMovieSources,
  type Library, type MovieDetails, type MovieSource, type SourceHeaders, type Track,
} from "./content";
import { isXiguaSource, type SavedMedia } from "./library";
import { GlassPane } from "./glass";
import { describeCacheProgress, retainedPartsLabel, sizeLabel, type CacheProgress } from "./cache-progress";
import { Dialog, errorText, Status } from "./ui";

export type SourceTab = "vod" | "music" | "cache";
type UpdateLibrary = (update: (library: Library) => Library) => void;
const tabs = [["vod", "影视", Clapperboard], ["music", "音乐", Music2], ["cache", "缓存", Download]] as const;
const modes = [["api", "MacCMS"], ["tvbox", "TVBox"], ["direct", "视频链接"]] as const;
const literalInput = { autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;
const maxPlaylistBytes = 4 * 1024 * 1024;

export function SourceDialog({ cacheEnabled, browserCache, transfers, cancellable, cacheError, onCancel, initialTab, library, saved, pending, onChange, onRemoveCache, onRetryCache, onPlayCache, onClose }: {
  cacheError: string;
  cacheEnabled: boolean;
  browserCache: boolean;
  transfers: Record<string, CacheProgress>;
  cancellable: Set<string>;
  onCancel: (key: string) => void;
  initialTab: SourceTab;
  library: Library;
  saved: Record<string, SavedMedia>;
  pending: Set<string>;
  onChange: UpdateLibrary;
  onRemoveCache: (entry: SavedMedia) => Promise<void>;
  onRetryCache: (entry: SavedMedia) => void;
  onPlayCache: (entry: SavedMedia) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState(initialTab);
  return <Dialog title={cacheEnabled ? "来源与缓存" : "来源设置"} onClose={onClose} className="source-dialog">
    <div className="settings-tabs" data-glass-host="" role="group" aria-label="设置分类">
      <GlassPane />
      {tabs.filter(([value]) => cacheEnabled || value !== "cache").map(([value, label, Icon]) => <button key={value} type="button" aria-pressed={tab === value} onClick={() => setTab(value)}>
        <Icon size={17} aria-hidden="true" /> {label}
      </button>)}
    </div>
    <div className="settings-panel">
      {tab === "vod" && <VodSettings sources={library.sources} movies={library.movies} change={onChange} />}
      {tab === "music" && <MusicSettings tracks={library.tracks} change={onChange} />}
      {tab === "cache" && browserCache && <p className="muted">缓存保存在当前浏览器。下载和投屏期间请保持页面打开，清除站点数据会移除缓存。</p>}
      {tab === "cache" && cacheError && <Status error>{cacheError}</Status>}
      {tab === "cache" && <CacheSettings transfers={transfers} cancellable={cancellable} cancel={onCancel}
        entries={Object.values(saved)} pending={pending} remove={onRemoveCache} retry={onRetryCache}
        play={entry => { onClose(); onPlayCache(entry); }} />}
    </div>
  </Dialog>;
}

function Upload({ accept, onFile }: { accept: string; onFile: (file: File) => void }) {
  return <label className="button compact file-button"><FileUp size={16} /> 从文件读取
    <input type="file" accept={accept} aria-label="从文件读取" onChange={event => {
      const file = event.target.files?.[0];
      if (file) onFile(file);
      event.target.value = "";
    }} />
  </label>;
}

async function readText(file: File) {
  if (file.size > maxPlaylistBytes) throw new Error("文件超过 4 MB。");
  return file.text();
}

function field(form: FormData, key: string) {
  return String(form.get(key) ?? "").trim();
}

function requiredAddress(value: string, message: string) {
  const url = httpUrl(value);
  if (!url) throw new Error(message);
  return url;
}

function RemoveButton({ title, onClick }: { title: string; onClick: () => void }) {
  return <button type="button" className="icon-button danger" aria-label={"移除 " + title} title={"移除 " + title} onClick={onClick}>
    <Trash2 size={16} />
  </button>;
}

function headersFrom(value: string): SourceHeaders | undefined {
  if (!value) return;
  try {
    const data = JSON.parse(value);
    if (data && typeof data === "object" && !Array.isArray(data) && Object.values(data).every(value => typeof value === "string")) return data;
  } catch { /* Report the input problem below. */ }
  throw new Error("请求头应为值都是字符串的 JSON 对象。");
}

function VodSettings({ sources, movies, change }: { sources: MovieSource[]; movies: MovieDetails[]; change: UpdateLibrary }) {
  const [mode, setMode] = useState<(typeof modes)[number][0]>("api");
  const [config, setConfig] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setError("");
    setNotice("");
    try {
      if (mode === "direct") {
        const title = field(data, "name");
        const raw = field(data, "urls").split(/\r?\n/).filter(line => line.trim());
        if (!title || !raw.length || raw.length > 200) throw new Error("请填写名称和 1 至 200 条视频链接。");
        const occurrences = new Map<string, number>();
        const episodes = raw.map((line, index) => {
          const input = line.trim();
          const separator = /^https?:\/\//i.test(input) ? -1 : input.search(/[|$]/);
          const url = requiredAddress(separator < 0 ? input : input.slice(separator + 1), "第 " + (index + 1) + " 行链接无效。");
          const label = (separator < 0 ? "" : input.slice(0, separator).trim()) || (raw.length === 1 ? "正片" : "第 " + (index + 1) + " 集");
          const number = (occurrences.get(label) ?? 0) + 1;
          occurrences.set(label, number);
          return { id: crypto.randomUUID(), label: label + (number > 1 ? " (" + number + ")" : ""), url,
            hls: data.has("hls") || isHls(url) };
        });
        const movie: MovieDetails = {
          id: crypto.randomUUID(), title, poster: "", description: "", year: "", remarks: "视频链接",
          lines: [{ id: "direct", label: "直连", episodes }],
        };
        change(library => ({ ...library, movies: [...library.movies, movie] }));
        setNotice("已添加到本地片库。");
      } else {
        const additions = mode === "tvbox" ? parseMovieSources(config) : [{
          id: crypto.randomUUID(), name: field(data, "name"),
          url: requiredAddress(field(data, "api"), "请输入 HTTP(S) 采集地址。"),
          headers: headersFrom(field(data, "headers")), ext: field(data, "ext"),
        }];
        const added = additions.filter(source => !sources.some(entry => entry.url === source.url));
        if (!added.length) throw new Error("这些来源已经添加。");
        if (sources.length + added.length > 32) throw new Error("最多可保存 32 个采集来源。");
        change(library => ({ ...library, sources: [...library.sources, ...added] }));
        setNotice("已添加 " + added.length + " 个影视来源。");
      }
      form.reset();
      setConfig("");
    } catch (problem) {
      setError(errorText(problem, "无法保存影视来源。"));
    }
  }
  return <>
    <h3>影视来源</h3>
    <div className="form-tabs" role="group" aria-label="添加方式">
      {modes.map(([value, label]) => <button key={value} type="button" aria-pressed={mode === value} onClick={() => {
        setMode(value);
        setNotice("");
        setError("");
      }}>{label}</button>)}
    </div>
    <form key={mode} onSubmit={submit} className="source-form">
      {mode === "tvbox" ? <label>TVBox JSON 配置 <textarea {...literalInput} value={config} rows={5} required
        placeholder={'{"sites":[{"name":"片库","type":1,"api":"https://example.com/api.php/provide/vod/"}]}'}
        onChange={event => setConfig(event.target.value)} /></label> : <>
        <label>{mode === "api" ? "来源名称" : "影片名称"} <input required name="name" maxLength={120} /></label>
        {mode === "api" ? <>
          <label>MacCMS JSON 采集地址 <input {...literalInput} required name="api" type="url" placeholder="https://example.com/api.php/provide/vod/" /></label>
          <details className="advanced-form"><summary>请求头与扩展参数</summary>
            <label>请求头 JSON <textarea {...literalInput} name="headers" rows={2} maxLength={16384} placeholder="{}" autoComplete="off" /></label>
            <label>扩展参数 <input {...literalInput} name="ext" maxLength={8192} autoComplete="off" /></label>
          </details>
        </> : <>
          <label>视频链接（每行一集） <textarea {...literalInput} name="urls" required rows={4}
            placeholder={"https://example.com/video.mp4\n第 2 集 | https://example.com/episode2.m3u8"} /></label>
          <label className="check-label"><input type="checkbox" name="hls" /> 以 HLS 播放无扩展名的链接</label>
        </>}
      </>}
      <div className="form-actions">
        <button type="submit" className="button primary"><Plus size={17} /> 保存来源</button>
        {mode === "tvbox" && <Upload accept=".json,application/json" onFile={file => {
          void readText(file).then(setConfig).catch(problem => setError(errorText(problem, "无法读取文件。")));
        }} />}
      </div>
    </form>
    {error && <Status error>{error}</Status>}
    {notice && <Status>{notice}</Status>}
    {(sources.length > 0 || movies.length > 0) && <div className="settings-list">
      {[...sources.map(entry => ({ id: entry.id, name: entry.name, builtin: isXiguaSource(entry),
        description: [isXiguaSource(entry) && "内置", entry.searchable === false ? "不可搜索" : "可搜索"].filter(Boolean).join(" · ") })),
        ...movies.map(entry => ({ id: entry.id, name: entry.title, description: "视频链接", builtin: false }))].map(entry =>
        <div className="settings-row" key={entry.id}>
          <Clapperboard size={19} /><span className="row-text"><strong>{entry.name}</strong><span>{entry.description}</span></span>
          {!entry.builtin && <RemoveButton title={entry.name} onClick={() => change(library => ({ ...library,
            sources: library.sources.filter(source => source.id !== entry.id), movies: library.movies.filter(movie => movie.id !== entry.id) }))} />}
        </div>)}
    </div>}
  </>;
}

function MusicSettings({ tracks, change }: { tracks: Track[]; change: UpdateLibrary }) {
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setError("");
    setNotice("");
    try {
      const title = field(data, "title");
      const url = requiredAddress(field(data, "url"), "请输入 HTTP(S) 音频链接。");
      const coverUrl = field(data, "cover");
      const cover = coverUrl ? requiredAddress(coverUrl, "封面需要 HTTP(S) 链接。") : undefined;
      if (!title) throw new Error("请填写歌曲名称。");
      if (tracks.some(track => url === track.url)) throw new Error("这条歌曲链接已经添加。");
      const track = { id: crypto.randomUUID(), title, url, cover, artist: field(data, "artist"), album: "", lyric: field(data, "lyric") };
      change(library => ({ ...library, tracks: [...library.tracks, track] }));
      setNotice("已添加到音乐页的曲目列表。");
      form.reset();
    } catch (problem) {
      setError(errorText(problem, "无法添加歌曲。"));
    }
  }
  return <>
    <h3>歌曲链接</h3>
    <form className="source-form" onSubmit={submit}>
      <div className="form-columns">
        <label>歌名 <input name="title" required maxLength={120} /></label>
        <label>歌手 <input name="artist" maxLength={120} /></label>
      </div>
      <label>音频链接 <input {...literalInput} name="url" type="url" required placeholder="https://example.com/song.mp3" /></label>
      <label>封面链接（可选） <input {...literalInput} name="cover" type="url" /></label>
      <label>LRC 歌词（可选） <textarea name="lyric" rows={3} maxLength={65536} placeholder="[00:00.00] 第一行" /></label>
      <div className="form-actions"><button type="submit" className="button primary"><Plus size={17} /> 保存歌曲</button></div>
    </form>
    {error && <Status error>{error}</Status>}
    {notice && <Status>{notice}</Status>}
    {tracks.length > 0 && <div className="settings-list">
      {tracks.map(track => <div className="settings-row" key={track.id}>
        <Music2 size={19} /><span className="row-text"><strong>{track.title}</strong><span>{track.artist || "歌曲链接"}</span></span>
        <RemoveButton title={track.title} onClick={() => change(library => ({ ...library,
          tracks: library.tracks.filter(entry => entry.id !== track.id) }))} />
      </div>)}
    </div>}
  </>;
}

function CacheMeter({ entry, progress }: { entry: SavedMedia; progress?: CacheProgress }) {
  const { phase, percent, metric, detail } = describeCacheProgress(progress);
  const status = percent === undefined ? phase : phase + " " + metric;
  const name = [entry.item.title, entry.item.subtitle].filter(Boolean).join(" ");
  return <div className="cache-meter">
    <div><strong>{status}</strong><span>{detail}</span></div>
    <progress aria-label={name + " 缓存进度"} aria-valuetext={status + "，" + detail} value={percent} max={100} />
  </div>;
}

function CacheSettings({ entries, pending, remove, retry, play, transfers, cancellable, cancel }: {
  transfers: Record<string, CacheProgress>; cancellable: Set<string>; cancel: (key: string) => void;
  retry: (entry: SavedMedia) => void;
  entries: SavedMedia[]; pending: Set<string>; remove: (entry: SavedMedia) => Promise<void>; play: (entry: SavedMedia) => void;
}) {
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState("");
  if (!entries.length) return <div className="empty-block"><Download size={29} /><span>还没有缓存的剧集或歌曲。</span></div>;
  const ordered = entries.map(entry => {
    const saving = !entry.path && pending.has(entry.item.key);
    const failure = !entry.path && !saving ? entry.failure : undefined;
    const status = entry.path ? sizeLabel(entry.size) : saving || failure ? "" : "等待完成";
    return {
      entry, saving, failure, order: saving ? 0 : failure ? 1 : 2,
      name: [entry.item.title, entry.item.subtitle].filter(Boolean).join(" "),
      subtitle: [entry.item.subtitle, status].filter(Boolean).join(" · "),
      failureId: "cache-failure-" + entry.id, retained: retainedPartsLabel(failure?.progress),
    };
  }).sort((a, b) => a.order - b.order);
  return <>
    <h3>缓存管理</h3>
    <div className="settings-list">
      {ordered.map(({ entry, saving, failure, name, subtitle, failureId, retained }) => <div className="settings-row" key={entry.id}>
        {entry.item.kind === "music" ? <Music2 size={19} /> : <Clapperboard size={19} />}
        <span className="row-text"><strong>{entry.item.title}</strong>{subtitle && <span>{subtitle}</span>}</span>
        {saving ? <>
          {cancellable.has(entry.item.key) && <button type="button" className="quiet-button"
            aria-label={"取消缓存 " + name}
            onClick={() => cancel(entry.item.key)}>取消缓存</button>}
          <CacheMeter entry={entry} progress={transfers[entry.item.key]} />
        </> : confirm === entry.id ? <>
          <button type="button" className="quiet-button" onClick={() => setConfirm("")}>取消</button>
          <button type="button" className="button danger compact" disabled={deleting === entry.id} onClick={() => {
            setDeleting(entry.id);
            setError("");
            void remove(entry).then(() => setConfirm("")).catch(problem => setError(errorText(problem, "无法删除缓存。")))
              .finally(() => setDeleting(""));
          }}>删除</button>
        </> : <>
          {failure && <button type="button" className="button compact cache-retry" aria-label={"重试缓存 " + name}
            aria-describedby={failureId} onClick={() => { setError(""); retry(entry); }}>重试</button>}
          {entry.path && <button type="button" className="button compact" onClick={() => play(entry)}>播放</button>}
          {!pending.has(entry.item.key) && <RemoveButton title={name} onClick={() => setConfirm(entry.id)} />}
        </>}
        {failure && <div className="cache-failure" role="status" id={failureId}>
          <p><strong>缓存失败</strong> {failure.message}</p>
          {retained && <p>{retained}</p>}
        </div>}
      </div>)}
    </div>
    {error && <Status error>{error}</Status>}
  </>;
}
