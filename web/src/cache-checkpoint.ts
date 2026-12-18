import type { CacheProgress } from "./cache-progress";

// Only list files after Cache.put and the length check have both succeeded.
// Uncommitted files left by a tab closing are never counted or reused.
export type Checkpoint = { digest: string; direct: boolean; total: number; parts: Record<string, number> };

export async function readCheckpoint(response?: Response): Promise<Checkpoint | undefined> {
  if (!response) return;
  const record = await response.json().catch(() => null);
  if (typeof record?.digest !== "string" || !/^[a-f0-9]{64}$/.test(record.digest) || typeof record.direct !== "boolean" || !Number.isSafeInteger(record.total) ||
      record.total <= 0 || record.total > 20_000 || !record.parts || typeof record.parts !== "object") return;
  const parts = Object.entries(record.parts);
  if (!parts.length || parts.length > record.total || parts.some(([name, size]) =>
    !/^part-\d+\.[a-z0-9]{1,8}$/.test(name) || typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0)) return;
  return record;
}

export function retainedProgress(checkpoint?: Checkpoint): CacheProgress | undefined {
  if (!checkpoint) return;
  const sizes = Object.values(checkpoint.parts);
  return {
    bytes: sizes.reduce((sum, size) => sum + size, 0),
    completedParts: sizes.length, totalParts: checkpoint.total,
  };
}

export function hlsCheckpoint(store: Pick<Cache, "keys" | "put" | "delete">, base: string, direct: boolean, previous?: Checkpoint) {
  const path = base + "partial.json";
  let current: Checkpoint | undefined;
  let dirty = 0;
  let first = !previous;
  let pending: Promise<void> = Promise.resolve();
  let last = performance.now();
  async function resume(digest: string, names: readonly string[]) {
    current = { digest, direct, total: names.length, parts: {} };
    const retained = new Set<string>();
    const matches = previous?.digest === digest && previous.total === names.length && previous.direct === direct;
    const planned = new Set(names);
    // This cache is scoped to one unfinished task. A changed plan may reuse the
    // same numerical filenames for entirely different assets.
    if (previous && !matches) { await store.delete(path); first = true; }
    for (const key of await store.keys()) {
      const file = new URL(key.url).pathname.slice(base.length);
      if (!file.startsWith("part-")) continue;
      if (matches && planned.has(file) && previous.parts[file]) {
        current.parts[file] = previous.parts[file];
        retained.add(file);
      } else {
        await store.delete(key);
      }
    }
    if (matches && retained.size !== Object.keys(previous.parts).length) {
      if (retained.size) await store.put(path, Response.json(current));
      else { await store.delete(path); first = true; }
    }
    return retained;
  }
  function flush() {
    const snapshot = current;
    if (!snapshot || !dirty) return pending;
    last = performance.now();
    dirty = 0;
    // Serialize writes so a slower, older snapshot cannot undo newer progress.
    pending = pending.catch(() => {}).then(() => store.put(path, Response.json(snapshot)));
    return pending;
  }
  return {
    resume, flush,
    saved(file: string, size: number) {
      if (!current) return;
      current.parts[file] = size;
      dirty++;
      if (first || dirty >= 16 || performance.now() - last >= 5000) {
        first = false;
        return flush();
      }
    },
    get progress() { return retainedProgress(current ?? previous); },
    async finish() {
      await pending;
      await store.delete(path);
    },
  };
}
