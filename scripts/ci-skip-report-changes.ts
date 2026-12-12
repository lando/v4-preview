import type { ReportedSkip, SkipReportModel } from "./ci-skip-report-data.ts";

/** Lines each file gained in a `git diff --unified=0`. */
export const addedLines = (diff: string): ReadonlyMap<string, ReadonlySet<number>> => {
  const added = new Map<string, Set<number>>();
  let file: string | undefined;
  for (const line of diff.split("\n")) {
    // Git appends a tab to a path that contains a space.
    const target = /^\+\+\+ (?:b\/(.+?)\t?|\/dev\/null)$/.exec(line);
    if (target !== null) {
      file = target[1];
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk === null || file === undefined) continue;
    const start = Number(hunk[1]);
    const lines = added.get(file) ?? new Set<number>();
    for (let number = start; number < start + Number(hunk[2] ?? 1); number++) lines.add(number);
    added.set(file, lines);
  }
  return added;
};

/** Keeps findings on added lines, so a pull request sees only the tests it introduced or changed. */
export const onChangedLines = (
  model: SkipReportModel,
  added: ReadonlyMap<string, ReadonlySet<number>>,
): SkipReportModel => {
  const changed = (test: ReportedSkip) =>
    test.line !== undefined && added.get(test.file)?.has(test.line) === true;
  return {
    stopped: model.stopped.filter(changed),
    neverRan: model.neverRan.filter(changed),
    unknown: model.unknown.filter(({ file }) => added.has(file)),
    staleAllowlist: [],
  };
};
