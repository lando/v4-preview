import { expect, test } from "bun:test";

import { repeatPaint, schedulePaint } from "../src/paint-timer.ts";

test("a pending paint or repeating frame cannot keep a finished command alive", () => {
  const paint = schedulePaint(() => {}, 60_000);
  const frames = repeatPaint(() => {}, 60_000);
  try {
    expect(paint.hasRef()).toBe(false);
    expect(frames.hasRef()).toBe(false);
  } finally {
    clearTimeout(paint);
    clearInterval(frames);
  }
});
