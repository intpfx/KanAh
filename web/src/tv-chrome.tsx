import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";

export type TvIconName = "settings" | "vod" | "music" | "search" | "film-result" | "music-result";

export function TvIcon({ name }: { name: TvIconName }) {
  return <span aria-hidden="true" className="tv-icon" style={{ maskImage: "url(/icons/" + name + ".svg)" }} />;
}

export interface ChromeRow {
  id: string;
  title: string;
  subtitle?: string;
  progress?: number;
  cache?: "saving" | "saved" | "failed";
}

export function ChromeRows({ rows, focus, selected, theme, blocked, onFocus, onSelect, onLong }: {
  rows: ChromeRow[];
  focus: number;
  selected: number;
  theme?: string;
  blocked?: boolean;
  onFocus: (index: number) => void;
  onSelect: (index: number) => void;
  onLong?: (index: number) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const held = useRef(false);

  useLayoutEffect(() => {
    const list = viewport.current;
    const row = list?.querySelector<HTMLElement>('[data-highlight="true"]');
    if (!list || !row) return;
    const shift = () => { list.scrollTop = row.offsetTop + (row.offsetHeight - list.clientHeight) / 2; };
    shift();
    const size = new ResizeObserver(shift);
    size.observe(list);
    return () => size.disconnect();
  }, [focus, rows.length]);

  useEffect(() => () => clearTimeout(timer.current), []);

  return <div className="tv-rows" ref={viewport} aria-label="选集" inert={blocked} style={{ "--track-color": theme } as CSSProperties}>
    <div className="tv-rows-track">
      {rows.map((row, index) => <button type="button" key={row.id} className="tv-row"
        data-highlight={focus === index} aria-current={selected === index ? "true" : undefined}
        onFocus={event => { if (event.currentTarget.matches(":focus-visible")) onFocus(index); }}
        onPointerDown={onLong ? event => {
          if (event.button !== 0) return;
          held.current = false;
          timer.current = setTimeout(() => { held.current = true; onLong(index); }, 650);
        } : undefined}
        onPointerUp={() => clearTimeout(timer.current)}
        onPointerCancel={() => clearTimeout(timer.current)}
        onPointerLeave={() => clearTimeout(timer.current)}
        onClick={() => {
          if (!held.current) onSelect(index);
          held.current = false;
        }}>
        <span className="tv-row-line">
          <span className={"tv-row-label" + (row.progress ? " has-progress" : "")}
            style={{ "--progress": (row.progress || 0) * 100 + "%" } as CSSProperties}>{row.title}</span>
          {row.cache === "saved" && <span className="tv-cache-dot" aria-label="已缓存">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8l2.5 2.5L12 5" /></svg>
          </span>}
          {row.cache === "saving" && <span className="tv-cache-ring" aria-label="正在缓存" />}
        </span>
        {row.subtitle && <span className="tv-row-subtitle">{row.subtitle}</span>}
      </button>)}
    </div>
  </div>;
}

interface GlyphLine { x: number; y: number; width: number; height: number }

export function ChromeTitle({ title, subtitle, position, duration, theme }: {
  title: string; subtitle?: string; position?: number; duration?: number; theme?: string;
}) {
  const group = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLHeadingElement>(null);
  const [lines, setLines] = useState<GlyphLine[]>([]);
  const clip = useId().replaceAll(":", "");
  useLayoutEffect(() => {
    const box = group.current;
    const heading = text.current;
    if (!box || !heading) return;
    const measure = () => {
      // Match the native title's reduction when a long title fills more than 65% of the scene.
      const stage = box.closest(".tv-scene")?.getBoundingClientRect() || { width: innerWidth, height: innerHeight };
      let size = stage.width * 0.042;
      heading.style.fontSize = size + "px";
      while (box.offsetHeight > stage.height * 0.65 && size > 12) {
        size *= 0.85;
        heading.style.fontSize = size + "px";
      }
      box.style.setProperty("--title-size", size + "px");
      if (!heading.firstChild) return;
      const range = document.createRange();
      range.selectNodeContents(heading);
      const base = heading.getBoundingClientRect();
      const next = [...range.getClientRects()].map(rect => ({
        x: rect.left - base.left, y: rect.top - base.top, width: rect.width, height: rect.height,
      }));
      setLines(next);
    };
    measure();
    document.fonts.addEventListener("loadingdone", measure);
    const size = new ResizeObserver(measure);
    size.observe(box);
    return () => { size.disconnect(); document.fonts.removeEventListener("loadingdone", measure); };
  }, [title, subtitle]);
  let remaining = duration && position ? Math.min(1, Math.max(0, position / duration))
    * lines.reduce((sum, line) => sum + line.width, 0) : 0;
  const paint = lines.flatMap((line, index) => {
    const width = Math.min(line.width, remaining);
    remaining -= line.width;
    return width > 0 ? [<rect key={index} x={line.x} y={line.y} width={width} height={line.height} />] : [];
  });
  if (!title) return null;
  return <div className="tv-title" ref={group}>
    <div className="tv-title-heading">
      <h1 ref={text}>{title}</h1>
      {paint.length > 0 && <><svg className="tv-paint-mask" aria-hidden="true">
        <defs><clipPath id={clip}>{paint}</clipPath></defs>
      </svg><span className="tv-title-fill" aria-hidden="true"
        style={{ color: theme || "#ff0000", clipPath: "url(#" + clip + ")" }}>{title}</span></>}
    </div>
    {subtitle && <p>{subtitle}</p>}
  </div>;
}

export function frameTheme(source: HTMLImageElement | HTMLVideoElement): string | undefined {
  const width = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
  const height = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
  if (!width || !height) return;
  const scale = Math.min(1, 64 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  try {
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return;
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const bins = Array.from({ length: 24 }, () => ({ weight: 0, saturation: 0, sin: 0, cos: 0 }));
    for (let index = 0; index < pixels.length; index += 4) {
      const r = pixels[index] / 255, g = pixels[index + 1] / 255, b = pixels[index + 2] / 255;
      const v = Math.max(r, g, b), spread = v - Math.min(r, g, b);
      const saturation = spread / v;
      if (pixels[index + 3] < 128 || v < 0.12 || v > 0.96 || saturation < 0.16) continue;
      const rawHue = v === r ? (g - b) / spread : v === g ? 2 + (b - r) / spread : 4 + (r - g) / spread;
      const hue = (rawHue * 60 + 360) % 360;
      const bin = bins[Math.floor(hue / 15)];
      const weight = saturation * v;
      bin.weight += weight;
      bin.saturation += saturation * weight;
      bin.sin += Math.sin(hue * Math.PI / 180) * weight;
      bin.cos += Math.cos(hue * Math.PI / 180) * weight;
    }
    const best = bins.reduce((a, b) => b.weight > a.weight ? b : a);
    if (best.weight < 1) return;
    const h = (Math.atan2(best.sin, best.cos) * 180 / Math.PI + 360) % 360;
    const s = Math.min(0.7, Math.max(0.35, best.saturation / best.weight));
    const chroma = 0.95 * s;
    const hslL = 0.95 - chroma / 2;
    const hslS = chroma / (1 - Math.abs(2 * hslL - 1));
    return "hsl(" + h + " " + hslS * 100 + "% " + hslL * 100 + "%)";
  } catch {
    return;
  }
}
