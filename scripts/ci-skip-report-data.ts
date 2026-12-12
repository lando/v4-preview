import { type LoggedTest, parseBunTestLog } from "./ci-test-history-data.ts";
import { type CiRun, DAY_MS, type JobTiming } from "./ci-timing-source.ts";
import { reportCode } from "./managed-report-issue.ts";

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
  readonly capped: boolean;
};

type TestRecord = {
  readonly file: string;
  readonly name: string;
  seen: boolean;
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
  readonly kind: "ran" | "absent";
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

const bindingKey = (binding: JobBinding): string => `${binding.workflow}\0${binding.job}`;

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
export const jobNameMatches = (jobName: string, jobId: string): boolean =>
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
      seen: false,
      ran: false,
      lastSkip: undefined,
    };
    entry.seen = true;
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
  job: Omit<CollectedJob, "incomplete" | "capped">,
  log: string | undefined,
): void => {
  if (log === undefined) {
    record(ledger, { ...job, incomplete: true, capped: false }, []);
    return;
  }
  const parsed = parseBunTestLog(log, { maxMatches: MAX_TESTS_PER_JOB, onOverflow: "stop" });
  record(ledger, { ...job, incomplete: parsed.incomplete, capped: parsed.capped }, parsed.tests);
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
  const provable = (file: string): boolean => {
    const bindings = owners.get(file) ?? [];
    return (
      bindings.length > 0 &&
      bindings.every((binding) => {
        const jobs = ledger.jobs.filter(
          (job) => job.workflow === binding.workflow && job.jobId === binding.job,
        );
        return jobs.length > 0 && jobs.every((job) => !job.incomplete && !job.capped);
      })
    );
  };
  const neverRan: ReportedSkip[] = [];
  const unknown: ReportedSkip[] = [];
  for (const test of ledger.tests.values()) {
    if (test.lastSkip === undefined || test.ran) continue;
    if (expectedSkips.some((entry) => matchesAllowlist(entry, test.file, test.name))) continue;
    const item = {
      file: test.file,
      name: test.name,
      lastJobName: test.lastSkip.jobName,
      lastRunId: test.lastSkip.runId,
    };
    (provable(test.file) ? neverRan : unknown).push(item);
  }
  const tests = [...ledger.tests.values()];
  const staleAllowlist = expectedSkips.flatMap((entry): StaleAllowlist[] => {
    const matching = tests.filter((test) => matchesAllowlist(entry, test.file, test.name));
    if (matching.some((test) => test.ran)) return [{ file: entry.file, name: entry.name, kind: "ran" }];
    return matching.length === 0 ? [{ file: entry.file, name: entry.name, kind: "absent" }] : [];
  });
  return {
    neverRan: neverRan.toSorted(compareReported),
    unknown: unknown.toSorted(compareReported),
    staleAllowlist: staleAllowlist.toSorted(
      (a, b) => a.file.localeCompare(b.file) || (a.name ?? "").localeCompare(b.name ?? ""),
    ),
  };
};

const skipLine = (item: ReportedSkip): string =>
  `- ${reportCode(item.name)}; last skipped by ${reportCode(item.lastJobName)} in run ${item.lastRunId}`;

const renderGroups = (items: readonly ReportedSkip[]): readonly string[] => {
  const groups = new Map<string, ReportedSkip[]>();
  for (const item of items) groups.set(item.file, [...(groups.get(item.file) ?? []), item]);
  return [...groups].flatMap(([file, tests]) => [`### ${reportCode(file)}`, "", ...tests.map(skipLine), ""]);
};

const staleLine = (entry: StaleAllowlist): string => {
  const target =
    entry.name === undefined
      ? reportCode(entry.file)
      : `${reportCode(entry.file)} (${reportCode(entry.name)})`;
  return entry.kind === "ran"
    ? `- ${target}; allowlisted as skipped, but it ran`
    : `- ${target}; allowlisted as skipped, but no collected job reported it`;
};

export const skipReportHasFindings = (model: SkipReportModel): boolean =>
  model.neverRan.length > 0 || model.unknown.length > 0 || model.staleAllowlist.length > 0;

export const renderSkipReport = (
  model: SkipReportModel,
  options: {
    readonly asOfMs: number;
    readonly windowDays: number;
    readonly notes: readonly string[];
    readonly maxNeverRan?: number;
  },
): string => {
  const end = new Date(options.asOfMs).toISOString().slice(0, 10);
  const start = new Date(options.asOfMs - options.windowDays * DAY_MS).toISOString().slice(0, 10);
  const neverRan = model.neverRan.slice(0, options.maxNeverRan);
  const omitted = model.neverRan.length - neverRan.length;
  const notes = [
    ...options.notes,
    ...(omitted > 0
      ? [`Issue body truncated; the workflow summary lists ${omitted} more never-ran tests.`]
      : []),
  ];
  const sections = [
    "# CI skip report",
    "",
    `Bun test results from the successful jobs of one \`${MAIN_BRANCH}\` run per day per workflow, ${start} to ${end}.`,
    "",
  ];
  if (!skipReportHasFindings(model))
    sections.push("No test was skipped in every collected job that reached it.", "");
  if (model.neverRan.length > 0) {
    sections.push(
      `## Never ran (${model.neverRan.length})`,
      "",
      "Skipped in every collected job that reached them, with no pass or fail.",
      "",
      ...renderGroups(neverRan),
    );
  }
  if (model.unknown.length > 0) {
    sections.push(
      `## Unknown (${model.unknown.length})`,
      "",
      "Skipped and never ran, but a job that owns the file was not collected, or its log was unreadable or incomplete.",
      "",
      ...renderGroups(model.unknown),
    );
  }
  if (model.staleAllowlist.length > 0) {
    sections.push(
      `## Stale allowlist (${model.staleAllowlist.length})`,
      "",
      ...model.staleAllowlist.map(staleLine),
      "",
    );
  }
  if (notes.length > 0) sections.push("## Notes", "", ...notes.map((note) => `- ${note}`), "");
  return sections.join("\n");
};

export const GITHUB_ISSUE_BODY_LIMIT = 65_536;

/** Renders the full report for the workflow summary and a never-ran-truncated copy that fits an issue body. */
export const fitSkipReportIssue = (
  model: SkipReportModel,
  options: {
    readonly asOfMs: number;
    readonly windowDays: number;
    readonly notes: readonly string[];
    readonly marker: string;
    readonly limit?: number;
  },
): { readonly report: string; readonly body: string } => {
  const limit = options.limit ?? GITHUB_ISSUE_BODY_LIMIT;
  const report = renderSkipReport(model, options);
  let body = `${options.marker}\n${report}`;
  for (let maxNeverRan = model.neverRan.length; body.length > limit && maxNeverRan > 0; ) {
    maxNeverRan = Math.floor(maxNeverRan / 2);
    body = `${options.marker}\n${renderSkipReport(model, { ...options, maxNeverRan })}`;
  }
  return { report, body };
};
