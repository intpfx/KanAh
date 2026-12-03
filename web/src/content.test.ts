import { expect, test } from "bun:test";
import { activeLyricIndex, parseLyrics, parseMovieSources, xiguaSource } from "./content";

test("TVBox imports JSON collection sources and excludes executable provider types", () => {
  const result = parseMovieSources(JSON.stringify({ sites: [
    { type: 3, api: "https://example.test/plugin.js" },
    { type: "1", api: "https://example.test/vod", name: "点播", searchable: 0, header: { Accept: "application/json" } },
    { type: 1, api: "https://example.test/vod" },
  ] }));
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ name: "点播", url: "https://example.test/vod", searchable: false, headers: { Accept: "application/json" } });
  expect(() => parseMovieSources('{"sites":[{"type":1,"api":"file:///var/data"}]}')).toThrow("TVBox");
});

test("synchronizes time-tagged lyrics including offsets, repeated timestamps and translation", () => {
  const lines = parseLyrics("[ti:歌曲]\n[offset:-100]\n[00:02.50][00:14.7] 海风\n[00:06] 远灯", "[00:02.40] Seabreeze\n[00:05.9] Light");
  expect(lines).toEqual([
    { time: 2.4, text: "海风", translation: "Seabreeze" },
    { time: 5.9, text: "远灯", translation: "Light" },
    { time: 14.6, text: "海风", translation: undefined },
  ]);
  expect(activeLyricIndex(lines, 0)).toBe(-1);
  expect(activeLyricIndex(lines, 5.9)).toBe(1);
});

test("keeps the native TV built-in collection address", async () => {
  const native = new URL("../../app/src/main/java/com/live/tv/", import.meta.url);
  const sources = await Bun.file(new URL("media/VodSourceStore.kt", native)).text();
  expect(sources.match(/XIGUA_API = "([^"]+)"/)?.[1]).toBe(xiguaSource.url);
});
