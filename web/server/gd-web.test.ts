import { expect, test } from "bun:test";
import { decodeGdDocument } from "./gd-web";

test("recovers UTF-8 song titles and lyrics from a Windows-1252 WebKit document", () => {
  const json = JSON.stringify({ name: "屋顶", artist: "周杰伦 / 温岚", lyric: "[00:10.00]听见 🎵" });
  const rendered = new TextDecoder("windows-1252").decode(new TextEncoder().encode(json));
  expect(rendered).not.toBe(json);
  expect(decodeGdDocument(rendered, "windows-1252")).toBe(json);
  expect(decodeGdDocument(json, "UTF-8")).toBe(json);
  expect(() => decodeGdDocument("\u00C0", "windows-1252")).toThrow();
});
