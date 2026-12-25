export const TEST_TIMINGS_FILE = ".bun-test-timings.json";
export const GUIDE_E2E_TIMINGS_FILE = ".guide-e2e-timings.json";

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

export type TimedShard = { readonly files: readonly string[]; readonly load: number };

/** The weight a file without a recorded timing gets: the median of the timed files. */
export const medianTiming = (files: readonly string[], timings: ReadonlyMap<string, number>): number => {
  const known = files
    .flatMap((file) => {
      const ms = timings.get(file);
      return ms === undefined ? [] : [ms];
    })
    .sort((a, b) => a - b);
  return known[Math.floor(known.length / 2)] ?? 1;
};

/**
 * Greedy longest-processing-time split of `files` into `count` nonempty shards.
 * A file without a recorded timing weighs the median of the timed files, so a
 * new file lands deterministically. Each shard's files are sorted.
 */
export const planTimedShards = (
  files: readonly string[],
  count: number,
  timings: ReadonlyMap<string, number>,
): readonly TimedShard[] => {
  if (!Number.isSafeInteger(count) || count < 1 || count > files.length) {
    throw new RangeError(`cannot split ${files.length} files into ${count} nonempty shards`);
  }
  const median = medianTiming(files, timings);
  const weight = (file: string): number => Math.max(1, timings.get(file) ?? median);

  // Bun packs contiguous path ranges. Assign the largest files first so one
  // large file doesn't inherit every smaller file that sorts before it.
  const shards: { readonly files: string[]; load: number }[] = Array.from({ length: count }, () => ({
    files: [],
    load: 0,
  }));
  for (const file of files.toSorted().sort((a, b) => weight(b) - weight(a))) {
    const shard = shards.reduce((lightest, candidate) =>
      candidate.load < lightest.load ? candidate : lightest,
    );
    shard.files.push(file);
    shard.load += weight(file);
  }
  return shards.map((shard) => ({ files: shard.files.sort(), load: shard.load }));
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
