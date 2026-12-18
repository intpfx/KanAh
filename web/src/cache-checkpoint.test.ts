import { expect, test } from "bun:test";
import { hlsCheckpoint, readCheckpoint, retainedProgress } from "./cache-checkpoint";
import { emptyLibrary, localMovies, type MovieDetails } from "./content";
import { durableItem, episodeItem, refreshDownload } from "./library";

const base = "/__kanah_cache/test/";
const digest = "a".repeat(64);
const names = ["part-1.ts", "part-2.ts", "part-3.ts"];

function storage() {
  const entries = new Map<string, Response>();
  const cache = {
    async keys() { return [...entries.keys()].map(key => new Request("https://example.test" + key)); },
    async put(key: string, value: Response) { entries.set(key, value); },
    async delete(key: string | Request) { return entries.delete(typeof key === "string" ? key : new URL(key.url).pathname); },
  };
  return { entries, cache, load: () => readCheckpoint(entries.get(base + "partial.json")?.clone()) };
}

test("checkpoints verified parts only and checks retained files still exist before resuming", async () => {
  const { cache, entries, load } = storage();
  const checkpoint = hlsCheckpoint(cache, base, true);
  expect((await checkpoint.resume(digest, names)).size).toBe(0);
  for (const name of names) await cache.put(base + name, new Response("body"));
  await checkpoint.saved(names[0], 4);
  await checkpoint.saved(names[2], 4);
  await checkpoint.flush();
  expect(retainedProgress(await load())).toEqual({ completedParts: 2, totalParts: 3, bytes: 8 });
  expect(entries.has(base + "complete.json")).toBe(false);
  entries.delete(base + names[2]);
  const next = hlsCheckpoint(cache, base, true, await load());
  expect([...(await next.resume(digest, names))]).toEqual([names[0]]);
  expect(next.progress).toEqual({ completedParts: 1, totalParts: 3, bytes: 4 });
  expect(entries.has(base + names[1])).toBe(false);
  await next.finish();
  expect(await load()).toBeUndefined();
  expect(entries.has(base + names[0])).toBe(true);
});

test("changed playlist or transport cannot reuse old part numbers", async () => {
  for (const direct of [true, false]) {
    const { cache, entries, load } = storage();
    const previous = hlsCheckpoint(cache, base, true);
    await previous.resume(digest, names);
    await cache.put(base + names[0], new Response("old"));
    await previous.saved(names[0], 3);
    const next = hlsCheckpoint(cache, base, direct, await load());
    expect((await next.resume(direct ? "b".repeat(64) : digest, names)).size).toBe(0);
    expect(entries.size).toBe(0);
  }
});

test("rejects invalid checkpoint sizes and paths", async () => {
  for (const parts of [{ "part-1.ts": 0 }, { "../part-1.ts": 4 }, { "part-1.ts": 0.1 }, { "part-1.ts": "2" }]) {
    expect(await readCheckpoint(Response.json({ direct: true, digest, total: 1, parts }))).toBeUndefined();
  }
});

test("retry resolves the original movie, line and episode again and never guesses a replacement", async () => {
  const details: MovieDetails = {
    title: "Test", id: "show", remarks: "", poster: "", description: "", year: "",
    lines: [{ id: "line", label: "Test", episodes: [{ id: "ep", url: "https://example.test/old", label: "1" }] }],
  };
  const library = { ...emptyLibrary, movies: [details] };
  const item = durableItem(episodeItem(library, details, localMovies, 0, 0));
  expect(item.streams).toEqual([]);
  details.lines[0].episodes[0].url = "https://example.test/fresh";
  details.lines[0].episodes.unshift({ id: "other", url: "https://example.test/other", label: "2" });
  const signal = new AbortController().signal;
  expect((await refreshDownload(library, item, signal)).item.streams[0].url).toBe("https://example.test/fresh");
  details.lines[0].episodes.pop();
  await expect(refreshDownload(library, item, signal)).rejects.toThrow("失效");
});
