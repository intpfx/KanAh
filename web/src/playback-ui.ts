import type { MovieDetails } from "./content";

type Line = MovieDetails["lines"][number];

// IDs belong to their own line. Prefer matching episode labels and never select a missing row.
export function equivalentEpisode(previous: Line | undefined, index: number, next: Line) {
  if (!next.episodes.length) return undefined;
  const label = previous?.episodes[index]?.label.trim();
  const match = label ? next.episodes.findIndex(episode => episode.label.trim() === label) : -1;
  return match >= 0 ? match : index < next.episodes.length ? index : 0;
}

export function sliderValue(position: number, duration: number) {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return 0;
  return Math.max(0, Math.min(duration, position));
}

export async function toggleFullscreen() {
  if (document.fullscreenElement) return document.exitFullscreen();
  const video = document.querySelector<HTMLVideoElement & { webkitEnterFullscreen?: () => void }>("video.tv-video");
  if (document.fullscreenEnabled && document.documentElement.requestFullscreen) {
    return document.documentElement.requestFullscreen();
  }
  if (video?.webkitEnterFullscreen) return video.webkitEnterFullscreen();
  throw new Error("当前浏览器不支持全屏。");
}
