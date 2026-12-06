export const TEST_TIMINGS_FILE = ".bun-test-timings.json";

export const parseTestTimings = (document: unknown, source: string): ReadonlyMap<string, number> => {
  if (
    typeof document !== "object" ||
    document === null ||
    !("version" in document) ||
    document.version !== 1 ||
    !("files" in document) ||
    typeof document.files !== "object" ||
    document.files === null ||
    Array.isArray(document.files)
  ) {
    throw new TypeError(`invalid timings document: ${source}`);
  }
  const timings = new Map<string, number>();
  for (const [file, ms] of Object.entries(document.files)) {
    if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 0) {
      throw new TypeError(`invalid timing for ${file} in ${source}`);
    }
    timings.set(file, ms);
  }
  return timings;
};

/** Shared advisory comparison; tiny baselines are too sensitive to startup jitter. */
export const compareTestTimings = (
  measured: ReadonlyMap<string, number>,
  baseline: ReadonlyMap<string, number>,
) => {
  const slowFiles: { file: string; elapsed: number; expected: number }[] = [];
  const ratios: number[] = [];
  for (const [file, elapsed] of measured) {
    const expected = baseline.get(file);
    if (expected === undefined) continue;
    if (elapsed > 30_000 && elapsed > 2 * expected) slowFiles.push({ file, elapsed, expected });
    if (expected >= 100) ratios.push(elapsed / expected);
  }
  ratios.sort((a, b) => a - b);
  const middle = (ratios.length - 1) / 2;
  const median =
    ratios.length === 0
      ? undefined
      : ((ratios[Math.floor(middle)] ?? 0) + (ratios[Math.ceil(middle)] ?? 0)) / 2;
  return {
    slowFiles,
    comparableFiles: ratios.length,
    median,
    degraded: ratios.length >= 10 && median !== undefined && median > 5,
  };
};
