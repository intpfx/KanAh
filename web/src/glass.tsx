import { useLayoutEffect, useState } from "react";
import { MonitorPlay, Music2, Settings2 } from "lucide-react";
import { GlassLayer, type GlassOptics } from "./components/liquid-glass/glass-layer";
import { GlassTabs } from "./components/liquid-glass/glass-tabs";
import type { View } from "./library";

export { GlassButton } from "./components/liquid-glass/glass-button";

// Keep the optics and resting height in sync with LiveSystem's LiveDockSearchSurface.
const dockSearchOptics: GlassOptics = {
  rim: 1.2, rimWidth: 1.2, inner: 0.7, bevel: 0.82, saturation: 1.25, frostEdge: 0.4,
  borderColor: "#fff", borderAlpha: 0.38, borderWidth: 0.8, shadow: 0.8, shadowOffset: 0.7,
  dark: { borderAlpha: 0.22 },
};

export function GlassPane({ expanded = false }: { expanded?: boolean }) {
  return <GlassLayer material="clear" restHeight={44} tint={expanded ? 0.78 : 0.56}
    optics={dockSearchOptics} blur={expanded ? 10 : 5} swell={false} pull={false} />;
}

const sections = [
  { value: "vod", label: "影视", icon: <MonitorPlay /> },
  { value: "music", label: "音乐", icon: <Music2 /> },
  { value: "settings", label: "设置", icon: <Settings2 /> },
] as const;

export function TouchNav({ view, onRoute }: { view: View; onRoute: (next: View) => void }) {
  return <nav className="touch-nav" aria-label="主导航">
    <GlassTabs<View> aria-label="切换页面" options={sections} value={view} onValueChange={onRoute}
      className="section-switch" highlightClassName="section-highlight" size="lg" />
  </nav>;
}

export function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useLayoutEffect(() => {
    const media = matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}

// Mobile keyboards can pan the visual viewport without resizing the layout viewport.
export function useDialogViewport() {
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement.style;
    function update() {
      if (!viewport || viewport.scale !== 1) return;
      root.setProperty("--visible-top", viewport.offsetTop + "px");
      root.setProperty("--visible-height", viewport.height + "px");
    }
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      root.removeProperty("--visible-top");
      root.removeProperty("--visible-height");
    };
  }, []);
}
