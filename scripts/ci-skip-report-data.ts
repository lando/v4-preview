import { type LoggedTest, parseBunTestLog } from "./ci-test-history-data.ts";
import type { CiRun, JobTiming } from "./ci-timing-source.ts";

export const DEFAULT_WINDOW_DAYS = 14;
export const MAIN_BRANCH = "main";
const MAX_TESTS_PER_JOB = 50_000;
const UNIT_JOB_BINDING = { workflow: "ci.yml", job: "unit-tests-linux-x64-shard" } as const;

export type JobBinding = {
  readonly workflow: string;
  readonly job: string;
};

export type ExpectedSkip = {
  readonly file: string;
  /** Full printed test name, including describe blocks; omit to cover the whole file. */
  readonly name?: string;
  readonly reason: string;
};

export type CollectedJob = {
  readonly workflow: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly runId: number;
  readonly createdAtMs: number;
  readonly incomplete: boolean;
};

type TestRecord = {
  readonly file: string;
  readonly name: string;
  ran: boolean;
  lastSkip: CollectedJob | undefined;
};

/** Per-test outcomes folded from every collected job, so job logs can be dropped once parsed. */
export type SkipLedger = {
  readonly jobs: CollectedJob[];
  readonly tests: Map<string, TestRecord>;
};

export type ReportedSkip = {
  readonly file: string;
  readonly name: string;
  readonly lastJobName: string;
  readonly lastRunId: number;
};

export type StaleAllowlist = {
  readonly file: string;
  readonly name: string | undefined;
  readonly kind: "unneeded" | "absent";
};

export type SkipReportModel = {
  readonly neverRan: readonly ReportedSkip[];
  readonly unknown: readonly ReportedSkip[];
  readonly staleAllowlist: readonly StaleAllowlist[];
};

export type BoundJob = {
  readonly githubJobId: number;
  readonly jobId: string;
  readonly jobName: string;
};

export type RunCandidate = {
  readonly workflow: string;
  readonly run: CiRun;
  readonly jobs: readonly BoundJob[];
};

export const bindingKey = (binding: JobBinding): string => `${binding.workflow}\0${binding.job}`;

export const ownerBindings = (
  inventory: readonly { readonly path: string; readonly owners: readonly string[] }[],
  selections: readonly {
    readonly id: string;
    readonly runner?: string;
    readonly jobs: readonly JobBinding[];
  }[],
): ReadonlyMap<string, readonly JobBinding[]> => {
  const byId = new Map(selections.map((selection) => [selection.id, selection]));
  const owners = new Map<string, readonly JobBinding[]>();
  for (const entry of inventory) {
    const bindings = new Map<string, JobBinding>();
    for (const owner of entry.owners) {
      const selection = byId.get(owner);
      const jobs =
        owner === "unit" ? [UNIT_JOB_BINDING] : selection?.runner === "go" ? [] : (selection?.jobs ?? []);
      for (const job of jobs) bindings.set(bindingKey(job), job);
    }
    if (bindings.size > 0) owners.set(entry.path, [...bindings.values()]);
  }
  return owners;
};

// GitHub names matrix jobs `<id> (<values>)` and reusable-workflow jobs `<caller id> / <called name>`.
const jobNameMatches = (jobName: string, jobId: string): boolean =>
  jobName === jobId || jobName.startsWith(`${jobId} (`) || jobName.startsWith(`${jobId} / `);

export const boundJobs = (
  run: CiRun,
  workflow: string,
  bindings: readonly JobBinding[],
): readonly BoundJob[] => {
  // A rerun attempt repeats only some jobs, so the latest attempt of each job wins.
  const latest = new Map<string, JobTiming>();
  for (const attempt of run.attempts) for (const job of attempt.jobs) latest.set(job.name, job);
  return [...latest.values()].flatMap((job) => {
    if (job.conclusion !== "success") return [];
    const binding = bindings.find(
      (candidate) => candidate.workflow === workflow && jobNameMatches(job.name, candidate.job),
    );
    return binding === undefined ? [] : [{ githubJobId: job.id, jobId: binding.job, jobName: job.name }];
  });
};

/** One run per UTC day: the one with the most successful bound jobs, then the newest. */
export const selectDailyRuns = (candidates: readonly RunCandidate[]): readonly RunCandidate[] => {
  const byDay = new Map<string, RunCandidate>();
  for (const candidate of candidates) {
    if (candidate.jobs.length === 0) continue;
    const day = new Date(candidate.run.createdAtMs).toISOString().slice(0, 10);
    const best = byDay.get(day);
    if (
      best === undefined ||
      candidate.jobs.length > best.jobs.length ||
      (candidate.jobs.length === best.jobs.length && candidate.run.createdAtMs > best.run.createdAtMs)
    )
      byDay.set(day, candidate);
  }
  return [...byDay.values()].toSorted((a, b) => b.run.createdAtMs - a.run.createdAtMs);
};

export const emptySkipLedger = (): SkipLedger => ({ jobs: [], tests: new Map() });

const record = (ledger: SkipLedger, job: CollectedJob, tests: readonly LoggedTest[]): void => {
  ledger.jobs.push(job);
  for (const test of tests) {
    const key = `${test.file}\0${test.name}`;
    const entry = ledger.tests.get(key) ?? {
      file: test.file,
      name: test.name,
      ran: false,
      lastSkip: undefined,
    };
    if (test.status === "pass" || test.status === "fail") entry.ran = true;
    // Jobs arrive in fetch order; pick the newest skip, then the first job name, so reports are stable.
    const last = entry.lastSkip;
    if (
      test.status === "skip" &&
      (last === undefined ||
        job.createdAtMs > last.createdAtMs ||
        (job.createdAtMs === last.createdAtMs && job.jobName < last.jobName))
    )
      entry.lastSkip = job;
    ledger.tests.set(key, entry);
  }
};

/** Folds one job into the ledger; an unreadable log (`undefined`) leaves its owners unproven. */
export const recordJobLog = (
  ledger: SkipLedger,
  job: Omit<CollectedJob, "incomplete">,
  log: string | undefined,
): void => {
  if (log === undefined) {
    record(ledger, { ...job, incomplete: true }, []);
    return;
  }
  const parsed = parseBunTestLog(log, { maxMatches: MAX_TESTS_PER_JOB, onLimit: "incomplete" });
  record(ledger, { ...job, incomplete: parsed.incomplete }, parsed.tests);
};

const matchesAllowlist = (entry: ExpectedSkip, file: string, name: string): boolean =>
  entry.file === file && (entry.name === undefined || entry.name === name);

const compareReported = (a: ReportedSkip, b: ReportedSkip): number =>
  a.file.localeCompare(b.file) || a.name.localeCompare(b.name);

export const classifySkippedTests = (input: {
  readonly ledger: SkipLedger;
  readonly owners: ReadonlyMap<string, readonly JobBinding[]>;
  readonly expectedSkips: readonly ExpectedSkip[];
}): SkipReportModel => {
  const { ledger, owners, expectedSkips } = input;
  // A skip proves the test never ran only when every job that owns its file was collected cleanly.
  const provable = (bindings: readonly JobBinding[]): boolean =>
    bindings.every((binding) => {
      const jobs = ledger.jobs.filter(
        (job) => job.workflow === binding.workflow && job.jobId === binding.job,
      );
      return jobs.length > 0 && jobs.every((job) => !job.incomplete);
    });
  const neverRan: ReportedSkip[] = [];
  const unknown: ReportedSkip[] = [];
  for (const test of ledger.tests.values()) {
    // Files outside the test inventory, such as generated guide scenarios, have no owning jobs to judge.
    const bindings = owners.get(test.file);
    if (bindings === undefined || test.lastSkip === undefined || test.ran) continue;
    if (expectedSkips.some((entry) => matchesAllowlist(entry, test.file, test.name))) continue;
    const item = {
      file: test.file,
      name: test.name,
      lastJobName: test.lastSkip.jobName,
      lastRunId: test.lastSkip.runId,
    };
    (provable(bindings) ? neverRan : unknown).push(item);
  }
  const tests = [...ledger.tests.values()];
  const staleAllowlist = expectedSkips.flatMap((entry): StaleAllowlist[] => {
    const matching = tests.filter((test) => matchesAllowlist(entry, test.file, test.name));
    if (matching.length === 0) return [{ file: entry.file, name: entry.name, kind: "absent" }];
    // A whole-file entry stays needed while any case it covers was skipped and never ran.
    return matching.some((test) => test.lastSkip !== undefined && !test.ran)
      ? []
      : [{ file: entry.file, name: entry.name, kind: "unneeded" }];
  });
  return {
    neverRan: neverRan.toSorted(compareReported),
    unknown: unknown.toSorted(compareReported),
    staleAllowlist: staleAllowlist.toSorted(
      (a, b) => a.file.localeCompare(b.file) || (a.name ?? "").localeCompare(b.name ?? ""),
    ),
  };
};

export const skipReportHasFindings = (model: SkipReportModel): boolean =>
  model.neverRan.length > 0 || model.unknown.length > 0 || model.staleAllowlist.length > 0;
