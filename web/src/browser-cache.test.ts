import { expect, test } from "bun:test";
import { writeBlocks } from "./browser-cache";

test("arbitrary response boundaries produce seekable blocks, including a short last block", async () => {
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const chunk of ["abc", "d", "efghijklm", "no"]) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  }));
  const result: string[] = [];
  await writeBlocks(response, async bytes => { result.push(new TextDecoder().decode(bytes)); }, new AbortController().signal, 4);
  expect(result).toEqual(["abcd", "efgh", "ijkl", "mno"]);
});

test("stops writing on cancellation", async () => {
  const abort = new AbortController();
  const writes: number[] = [];
  await expect(writeBlocks(new Response("abcdefgh"), async bytes => {
    writes.push(bytes.length);
    abort.abort();
  }, abort.signal, 4)).rejects.toThrow();
  expect(writes).toEqual([4]);
});

test("receives byte updates before a slow download fills the first cache block", async () => {
  const events: string[] = [];
  const source = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(1));
      controller.enqueue(new Uint8Array(2));
      controller.close();
    },
  }));
  await writeBlocks(source, async block => { events.push("store " + block.byteLength); },
    new AbortController().signal, 8, size => events.push("read " + size));
  expect(events).toEqual(["read 1", "read 2", "store 3"]);
});
