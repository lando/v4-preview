import type { ReportedSkip, SkipReportModel } from "./ci-skip-report-data.ts";
import { CiTimingReportError } from "./ci-timing-source.ts";

/** Lines each file gained in a `git diff --unified=0` with `b/` destination prefixes. */
export const addedLines = (diff: string): ReadonlyMap<string, ReadonlySet<number>> => {
  const added = new Map<string, Set<number>>();
  let file: string | undefined;
  for (const line of diff.split("\n")) {
    // A deleted file (`/dev/null`) or a path git had to quote leaves no file to credit.
    // Git appends a tab to a path that contains a space.
    if (line.startsWith("+++ ")) {
      file = /^\+\+\+ b\/(.+?)\t?$/.exec(line)?.[1];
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

const git = (args: readonly string[]): string => {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0)
    throw new CiTimingReportError(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
};

/** Lines the working tree added since its merge base with `rev`, counting every line of an untracked file. */
export const changedLinesSince = async (rev: string): Promise<ReadonlyMap<string, ReadonlySet<number>>> => {
  const base = git(["merge-base", rev, "HEAD"]).trim();
  // Pin quoting and prefixes so user diff settings cannot change the headers `addedLines` reads.
  const diff = git([
    "-c",
    "core.quotePath=false",
    "diff",
    "--unified=0",
    "--no-color",
    "--no-ext-diff",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    base,
  ]);
  const added = new Map(addedLines(diff));
  for (const file of git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean)) {
    const lines = (await Bun.file(file).text()).split("\n").length;
    added.set(file, new Set(Array.from({ length: lines }, (_, index) => index + 1)));
  }
  return added;
};
