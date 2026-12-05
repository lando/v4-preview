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
