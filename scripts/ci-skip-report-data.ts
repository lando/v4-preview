import { DAY_MS } from "./ci-timing-source.ts";
import type { ReportedTest } from "./test-results.ts";

export const DEFAULT_WINDOW_DAYS = 14;
export const MAIN_BRANCH = "main";
const UNIT_OWNER = "unit";
const UNIT_WORKFLOW = "ci.yml";
/** A never-ran test first reported within this many days counts as new. */
const NEW_DAYS = 3;
/** Skips on this many later days, with no run in between, mean a test stopped running. */
const STOPPED_DAYS = 2;

/** The scheduled report reads a window of daily runs; `--run` reads one run and `--results` a local directory. */
export type ReportScope =
  | { readonly windowDays: number }
  | { readonly runId: number }
  | { readonly resultsDir: string };

export type ExpectedSkip = {
  readonly file: string;
  /** Full printed test name, including describe blocks; omit to cover every skipped test in the file. */
  readonly name?: string;
  readonly reason: string;
};

type SelectionShape = {
  readonly id: string;
  readonly runner?: string;
  readonly jobs: readonly { readonly workflow: string }[];
};

/** Maps each test file to the selections (and `unit`) whose results can prove its tests ran. */
export const owningSelections = (
  inventory: readonly { readonly path: string; readonly owners: readonly string[] }[],
  selections: readonly SelectionShape[],
): ReadonlyMap<string, readonly string[]> => {
  const bun = new Set(selections.filter((selection) => selection.runner !== "go").map(({ id }) => id));
  const owners = new Map<string, readonly string[]>();
  for (const entry of inventory) {
    const owning = entry.owners.filter((owner) => owner === UNIT_OWNER || bun.has(owner));
    if (owning.length > 0) owners.set(entry.path, owning);
  }
  return owners;
};

export const resultWorkflows = (selections: readonly SelectionShape[]): readonly string[] =>
  [
    ...new Set([
      UNIT_WORKFLOW,
      ...selections
        .filter((selection) => selection.runner !== "go")
        .flatMap(({ jobs }) => jobs.map((job) => job.workflow)),
    ]),
  ].sort();

export type CollectedRun = {
  readonly workflow: string;
  readonly id: number;
  readonly createdAtMs: number;
  readonly headSha: string;
};

/** One run per UTC day: the one that uploaded the most result artifacts, then the newest. */
export const selectDailyRuns = <Run extends { readonly createdAtMs: number }>(
  candidates: readonly { readonly run: Run; readonly artifacts: number }[],
): readonly Run[] => {
  const byDay = new Map<string, { readonly run: Run; readonly artifacts: number }>();
  for (const candidate of candidates) {
    if (candidate.artifacts === 0) continue;
    const day = new Date(candidate.run.createdAtMs).toISOString().slice(0, 10);
    const best = byDay.get(day);
    if (
      best === undefined ||
      candidate.artifacts > best.artifacts ||
      (candidate.artifacts === best.artifacts && candidate.run.createdAtMs > best.run.createdAtMs)
    )
      byDay.set(day, candidate);
  }
  return [...byDay.values()].map(({ run }) => run).toSorted((a, b) => b.createdAtMs - a.createdAtMs);
};

type Sighting = { readonly run: CollectedRun; readonly owner: string; readonly line: number | undefined };

type TestRecord = {
  readonly file: string;
  readonly name: string;
  first: Sighting;
  latest: Sighting;
  lastRun: Sighting | undefined;
  lastSkip: Sighting | undefined;
  readonly skipDays: Set<string>;
};

/** Per-test outcomes folded from every collected report, so reports can be dropped once read. */
export type SkipLedger = {
  readonly tests: Map<string, TestRecord>;
  /** Owners that reported each file at least once. */
  readonly reporters: Map<string, Set<string>>;
  /** Each owner's earliest report in the window. */
  readonly ownerSince: Map<string, number>;
};

export const emptySkipLedger = (): SkipLedger => ({
  tests: new Map(),
  reporters: new Map(),
  ownerSince: new Map(),
});

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const newer = (a: Sighting, b: Sighting | undefined): boolean =>
  b === undefined ||
  a.run.createdAtMs > b.run.createdAtMs ||
  (a.run.createdAtMs === b.run.createdAtMs && a.owner < b.owner);

export const recordReport = (
  ledger: SkipLedger,
  run: CollectedRun,
  owner: string,
  tests: readonly ReportedTest[],
): void => {
  ledger.ownerSince.set(owner, Math.min(ledger.ownerSince.get(owner) ?? run.createdAtMs, run.createdAtMs));
  for (const test of tests) {
    const reporters = ledger.reporters.get(test.file) ?? new Set();
    reporters.add(owner);
    ledger.reporters.set(test.file, reporters);
    const seen: Sighting = { run, owner, line: test.line };
    const key = `${test.file}\0${test.name}`;
    const entry = ledger.tests.get(key) ?? {
      file: test.file,
      name: test.name,
      first: seen,
      latest: seen,
      lastRun: undefined,
      lastSkip: undefined,
      skipDays: new Set(),
    };
    if (run.createdAtMs < entry.first.run.createdAtMs) entry.first = seen;
    if (newer(seen, entry.latest)) entry.latest = seen;
    if ((test.status === "pass" || test.status === "fail") && newer(seen, entry.lastRun))
      entry.lastRun = seen;
    if (test.status === "skip") {
      entry.skipDays.add(utcDay(run.createdAtMs));
      if (newer(seen, entry.lastSkip)) entry.lastSkip = seen;
    }
    ledger.tests.set(key, entry);
  }
};

export type ReportedSkip = {
  readonly file: string;
  readonly name: string;
  readonly line: number | undefined;
  readonly owner: string;
  readonly runId: number;
  readonly headSha: string;
};

export type StoppedTest = ReportedSkip & { readonly lastRanAtMs: number; readonly skippedDays: number };
export type NeverRanTest = ReportedSkip & { readonly isNew: boolean };
export type UnprovenFile = {
  readonly file: string;
  readonly tests: number;
  readonly missing: readonly string[];
};

export type StaleAllowlist = {
  readonly file: string;
  readonly name: string | undefined;
  readonly kind: "unneeded" | "absent";
};

export type SkipReportModel = {
  readonly stopped: readonly StoppedTest[];
  readonly neverRan: readonly NeverRanTest[];
  readonly unknown: readonly UnprovenFile[];
  readonly staleAllowlist: readonly StaleAllowlist[];
};

const matchesAllowlist = (entry: ExpectedSkip, file: string, name: string): boolean =>
  entry.file === file && (entry.name === undefined || entry.name === name);

const byLocation = <T extends { readonly file: string; readonly name: string }>(a: T, b: T): number =>
  a.file.localeCompare(b.file) || a.name.localeCompare(b.name);

export const classifySkippedTests = (input: {
  readonly ledger: SkipLedger;
  readonly owners: ReadonlyMap<string, readonly string[]>;
  readonly expectedSkips: readonly ExpectedSkip[];
  readonly asOfMs: number;
}): SkipReportModel => {
  const { ledger, owners, expectedSkips, asOfMs } = input;
  // A skip proves a test never ran only when every selection that owns its file reported it.
  const missing = (file: string): readonly string[] =>
    (owners.get(file) ?? []).filter((owner) => !ledger.reporters.get(file)?.has(owner));
  const stopped: StoppedTest[] = [];
  const neverRan: NeverRanTest[] = [];
  const unproven = new Map<string, { tests: number; missing: readonly string[] }>();
  for (const test of ledger.tests.values()) {
    // Files outside the test inventory, such as generated guide scenarios, have no owners to judge.
    if (!owners.has(test.file) || test.lastSkip === undefined) continue;
    if (expectedSkips.some((entry) => matchesAllowlist(entry, test.file, test.name))) continue;
    const gaps = missing(test.file);
    const skip = test.lastSkip;
    const item: ReportedSkip = {
      file: test.file,
      name: test.name,
      line: test.latest.line,
      owner: skip.owner,
      runId: skip.run.id,
      headSha: skip.run.headSha,
    };
    if (test.lastRun !== undefined) {
      const ranDay = utcDay(test.lastRun.run.createdAtMs);
      const skippedDays = [...test.skipDays].filter((day) => day > ranDay).length;
      if (gaps.length === 0 && skippedDays >= STOPPED_DAYS)
        stopped.push({ ...item, lastRanAtMs: test.lastRun.run.createdAtMs, skippedDays });
      continue;
    }
    if (gaps.length > 0) {
      const file = unproven.get(test.file) ?? { tests: 0, missing: gaps };
      file.tests++;
      unproven.set(test.file, file);
      continue;
    }
    // A test is new once its owner was already reporting before the test first appeared.
    const since = ledger.ownerSince.get(test.first.owner) ?? test.first.run.createdAtMs;
    const isNew =
      test.first.run.createdAtMs > since && test.first.run.createdAtMs >= asOfMs - NEW_DAYS * DAY_MS;
    neverRan.push({ ...item, isNew });
  }
  const tests = [...ledger.tests.values()];
  const staleAllowlist = expectedSkips.flatMap((entry): StaleAllowlist[] => {
    const matching = tests.filter((test) => matchesAllowlist(entry, test.file, test.name));
    if (matching.length === 0) return [{ file: entry.file, name: entry.name, kind: "absent" }];
    // An entry stays needed while a case it covers is skipped more recently than it ran.
    return matching.some((test) => test.lastSkip !== undefined && newer(test.lastSkip, test.lastRun))
      ? []
      : [{ file: entry.file, name: entry.name, kind: "unneeded" }];
  });
  return {
    stopped: stopped.toSorted(byLocation),
    neverRan: neverRan.toSorted(byLocation),
    unknown: [...unproven]
      .map(([file, { tests, missing }]) => ({ file, tests, missing }))
      .toSorted((a, b) => a.file.localeCompare(b.file)),
    staleAllowlist: staleAllowlist.toSorted(
      (a, b) => a.file.localeCompare(b.file) || (a.name ?? "").localeCompare(b.name ?? ""),
    ),
  };
};

export const skipReportHasFindings = (model: SkipReportModel): boolean =>
  model.stopped.length > 0 ||
  model.neverRan.length > 0 ||
  model.unknown.length > 0 ||
  model.staleAllowlist.length > 0;
