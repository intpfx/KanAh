import { expect, test } from "bun:test";
import { equivalentEpisode, sliderValue } from "./playback-ui";

const line = (...labels: string[]) => ({
  label: "线路", id: "a", episodes: labels.map((label, i) => ({ id: String(i), label, url: "" })),
});

test("changing lines keeps the same episode across reordered and shorter lists", () => {
  const previous = line("预告", "第 1 集", "第 2 集");
  expect(equivalentEpisode(previous, 2, line("第 1 集", "第 2 集"))).toBe(1);
  expect(equivalentEpisode(previous, 1, line("A", "B"))).toBe(1);
  expect(equivalentEpisode(previous, 2, line("正片"))).toBe(0);
  expect(equivalentEpisode(previous, 0, line())).toBeUndefined();
});

test("the timeline never seeks past a finite duration or reports NaN", () => {
  expect(sliderValue(5.2, 12)).toBe(5.2);
  expect(sliderValue(4, 3.5)).toBe(3.5);
  for (const value of [-1, NaN, Infinity]) {
    expect(sliderValue(value, 50)).toBe(0);
    expect(sliderValue(12, value)).toBe(0);
  }
});
