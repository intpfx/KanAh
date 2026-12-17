import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describeCacheProgress } from "./cache-progress";
import { emptyLibrary } from "./content";
import { MediaActions, SceneTools } from "./playback-controls";
import { initialPlayerState } from "./player";
import { SourceDialog } from "./settings";

test("progress uses known byte lengths first and stays below completion until the cache commits", () => {
  const report = describeCacheProgress({
    bytes: 3 * 1024 ** 2, totalBytes: 8 * 1024 ** 2, completedParts: 1, totalParts: 2,
  });
  expect(report).toEqual({ phase: "缓存中", percent: 37, metric: "37%", detail: "3.0 MB / 8.0 MB" });
  expect(describeCacheProgress({ bytes: 0, totalBytes: 100 }).percent).toBe(0);
  expect(describeCacheProgress({ bytes: 1, totalBytes: 1000 }).metric).toBe("<1%");
  for (const bytes of [999, 1000, 1001]) {
    expect(describeCacheProgress({ bytes, totalBytes: 1000, phase: "verifying" }))
      .toMatchObject({ phase: "校验中", percent: 99, metric: "99%" });
  }
});

test("unknown sizes show received bytes without inventing a percentage", () => {
  expect(describeCacheProgress()).toMatchObject({ phase: "准备中", metric: "0 B", percent: undefined });
  for (const totalBytes of [0, -1, NaN, Infinity, undefined]) {
    expect(describeCacheProgress({ bytes: 512, totalBytes, phase: "retrying" }))
      .toEqual({ phase: "重试中", detail: "已下载 512 B", metric: "512 B", percent: undefined });
  }
});

test("HLS reports completed parts alongside the actual size", () => {
  expect(describeCacheProgress({ bytes: 1024 ** 3, completedParts: 2, totalParts: 3 }))
    .toMatchObject({ percent: 66, detail: "2 / 3 个分片 · 1.00 GB" });
  expect(describeCacheProgress({ bytes: 400, completedParts: 3, totalParts: 3 }).percent).toBe(99);
});

test("desktop and touch cache controls expose the same active progress", () => {
  const controls = { manage: false, cache: "saving", cacheProgress: { bytes: 30, totalBytes: 50 }, onCache() {} } as const;
  const desktop = createElement(SceneTools, { ...controls, video: true, play: initialPlayerState, fullscreen: false, onMenu() {} });
  const touch = createElement(MediaActions, controls);
  for (const element of [desktop, touch]) {
    const html = renderToStaticMarkup(element);
    expect(html).toContain('aria-label="缓存中 60%，查看缓存管理"');
    expect(html).toContain(">60%<");
  }
  expect(renderToStaticMarkup(createElement(MediaActions, { ...controls, cacheProgress: { bytes: 1536 } }))).toContain(">1.5 KB<");
  expect(renderToStaticMarkup(createElement(MediaActions, { ...controls, cache: "saved" }))).toContain("已缓存");
});

test("cache management shows both progress modes and only cancels a task owned by this page", () => {
  const entry = (key: string) => ({
    id: key, item: { key, kind: "vod" as const, title: "样片", subtitle: key, streams: [] },
  });
  const html = renderToStaticMarkup(createElement(SourceDialog, {
    initialTab: "cache", library: emptyLibrary, cacheEnabled: true, browserCache: true, cacheError: "来源返回 HTTP 403",
    saved: { a: entry("a"), b: entry("b") }, pending: new Set(["a", "b"]), cancellable: new Set(["b"]),
    transfers: { a: { bytes: 512, totalBytes: 1024 }, b: { bytes: 1024 } },
    onCancel() {}, onChange() {}, async onRemoveCache() {}, onPlayCache() {}, onClose() {},
  }));
  const meters = html.match(/<progress[^>]*>/g) ?? [];
  expect(meters).toHaveLength(2);
  expect(html).toContain("来源返回 HTTP 403");
  expect(meters[0]).toContain('value="50"');
  expect(meters[1]).not.toContain("value=");
  expect(meters[1]).toContain("已下载 1 KB");
  expect(html).toContain('aria-label="取消缓存 样片 b"');
  expect(html).not.toContain('aria-label="取消缓存 样片 a"');
});
