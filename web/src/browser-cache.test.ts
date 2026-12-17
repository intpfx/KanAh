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
