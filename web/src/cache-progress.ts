export type CacheProgress = {
  bytes: number;
  totalBytes?: number;
  completedParts?: number;
  totalParts?: number;
  phase?: "preparing" | "downloading" | "verifying" | "retrying";
};

const phases = { preparing: "准备中", downloading: "缓存中", verifying: "校验中", retrying: "重试中" };

function count(value?: number) {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function sizeLabel(bytes: number | undefined) {
  if (bytes === undefined) return "";
  const size = count(bytes);
  if (size < 1024) return size + " B";
  if (size < 1024 ** 2) return Math.round(size / 1024 * 10) / 10 + " KB";
  if (size < 1024 ** 3) return (size / 1024 ** 2).toFixed(1) + " MB";
  return (size / 1024 ** 3).toFixed(2) + " GB";
}

// Bytes received before an error are not necessarily reusable. Show only retained parts.
export function retainedPartsLabel(progress?: CacheProgress) {
  if (progress?.completedParts === undefined) return "";
  const completed = count(progress.completedParts);
  const total = count(progress.totalParts);
  const parts = total ? Math.min(completed, total) + " / " + total : completed;
  return "已保留 " + parts + " 个分片 · " + sizeLabel(progress.bytes);
}

// Completion is signalled by the committed cache entry, not the last network chunk.
export function describeCacheProgress(progress: CacheProgress = { bytes: 0, phase: "preparing" }) {
  const phase = phases[progress.phase ?? "downloading"];
  const bytes = count(progress.bytes);
  const totalBytes = count(progress.totalBytes);
  const totalParts = count(progress.totalParts);
  const parts = Math.min(totalParts, count(progress.completedParts));
  const total = totalBytes || totalParts;
  const done = totalBytes ? bytes : parts;
  const percent = total ? Math.min(99, Math.floor(done * 100 / total)) : undefined;
  const amount = sizeLabel(bytes);
  const detail = totalBytes ? amount + " / " + sizeLabel(totalBytes)
    : totalParts ? parts + " / " + totalParts + " 个分片 · " + amount
    : "已下载 " + amount;
  const metric = percent === undefined ? amount : percent === 0 && done > 0 ? "<1%" : percent + "%";
  return { phase, percent, detail, metric };
}
