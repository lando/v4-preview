import { type LoggedTest, parseBunTestLog } from "./ci-test-history-data.ts";
import { type CiRun, DAY_MS } from "./ci-timing-source.ts";
import { reportCode } from "./managed-report-issue.ts";

export const DEFAULT_WINDOW_DAYS = 14;
export const WEEKLY_WINDOW_DAYS = 21;
export const MONTHLY_WINDOW_DAYS = 62;
export const SKIP_REPORT_MAX_MATCHES = 50_000;
export const MAIN_BRANCH = "main";
export const UNIT_JOB_BINDING = {
  workflow: "ci.yml",
  job: "unit-tests-linux-x64-shard",
} as const;

export type JobBinding = {
  readonly workflow: string;
  readonly job: string;
};

export type ExpectedSkip = {
  readonly file: string;
  readonly name?: string;
  readonly reason: string;
  readonly windowDays?: number;
};

export type SkipReportJobResult = {
  readonly workflow: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly runId: number;
  readonly createdAtMs: number;
  readonly tests: readonly LoggedTest[];
  readonly incomplete: boolean;
  readonly capped: boolean;
};

export type ReportedSkip = {
  readonly file: string;
  readonly name: string;
  readonly reason: string | undefined;
  readonly lastJobName: string;
  readonly lastRunId: number;
  readonly lastCreatedAtMs: number;
};

export type StaleAllowlist = {
  readonly file: string;
  readonly name: string | undefined;
  readonly reason: string;
  readonly kind: "ran" | "absent";
};

export type SkipReportModel = {
  readonly neverRan: readonly ReportedSkip[];
  readonly unknown: readonly ReportedSkip[];
  readonly staleAllowlist: readonly StaleAllowlist[];
};

export type SizedRun = {
  readonly createdAtMs: number;
  readonly bytes: number;
};

const testKey = (file: string, name: string): string => `${file}\0${name}`;

const restrictedCronField = (field: string | undefined): boolean =>
  field !== undefined && field !== "*" && !field.startsWith("*/");

export const windowDaysFromCron = (cron: string, fallback = DEFAULT_WINDOW_DAYS): number => {
  const fields = cron.trim().split(/\s+/);
  const dayOfMonth = fields.length === 6 ? fields[3] : fields[2];
  const weekday = fields.length === 6 ? fields[5] : fields[4];
  if (restrictedCronField(weekday)) return Math.max(fallback, WEEKLY_WINDOW_DAYS);
  if (restrictedCronField(dayOfMonth)) return Math.max(fallback, MONTHLY_WINDOW_DAYS);
  return fallback;
};

export const windowDaysFromCrons = (crons: readonly string[], fallback = DEFAULT_WINDOW_DAYS): number =>
  crons.length === 0
    ? fallback
    : Math.max(fallback, ...crons.map((cron) => windowDaysFromCron(cron, fallback)));

export const scheduleCrons = (workflowYaml: string): readonly string[] => {
  const parsed: unknown = Bun.YAML.parse(workflowYaml);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const on = (parsed as Record<string, unknown>).on;
  if (typeof on !== "object" || on === null || Array.isArray(on)) return [];
  const schedule = (on as Record<string, unknown>).schedule;
  if (!Array.isArray(schedule)) return [];
  return schedule.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
    const cron = (entry as Record<string, unknown>).cron;
    return typeof cron === "string" && cron.trim() !== "" ? [cron] : [];
  });
};

export const bunTestBindings = (
  selections: readonly { readonly runner?: string; readonly jobs: readonly JobBinding[] }[],
): readonly JobBinding[] => {
  const unique = new Map<string, JobBinding>();
  const add = (binding: JobBinding) => unique.set(`${binding.workflow}\0${binding.job}`, binding);
  add(UNIT_JOB_BINDING);
  for (const selection of selections) {
    if (selection.runner === "go") continue;
    for (const job of selection.jobs) add(job);
  }
  return [...unique.values()];
};

export const jobNameMatches = (jobName: string, jobId: string): boolean =>
  jobName === jobId || jobName.startsWith(`${jobId} (`);

export const yamlJobIdForName = (
  jobName: string,
  bindings: readonly JobBinding[],
  workflow: string,
): string | undefined => {
  const matches = bindings
    .filter((binding) => binding.workflow === workflow && jobNameMatches(jobName, binding.job))
    .toSorted((a, b) => b.job.length - a.job.length);
  return matches[0]?.job;
};

export const selectDailySuccessfulMainRuns = (
  runs: readonly CiRun[],
  options: { readonly asOfMs: number; readonly windowDays: number; readonly branch?: string },
): readonly CiRun[] => {
  const start = options.asOfMs - options.windowDays * DAY_MS;
  const branch = options.branch ?? MAIN_BRANCH;
  const byDay = new Map<string, CiRun>();
  for (const run of runs) {
    if (
      run.createdAtMs < start ||
      run.createdAtMs > options.asOfMs ||
      run.conclusion !== "success" ||
      (run.headBranch !== undefined && run.headBranch !== branch)
    ) {
      continue;
    }
    const day = new Date(run.createdAtMs).toISOString().slice(0, 10);
    const previous = byDay.get(day);
    if (previous === undefined || run.createdAtMs > previous.createdAtMs) byDay.set(day, run);
  }
  return [...byDay.values()].toSorted((a, b) => b.createdAtMs - a.createdAtMs);
};

export const takeRunsWithinBudget = (
  runs: readonly SizedRun[],
  budget: number,
): { readonly kept: readonly SizedRun[]; readonly omitted: boolean } => {
  const kept: SizedRun[] = [];
  let used = 0;
  for (const run of runs) {
    if (used + run.bytes > budget) return { kept, omitted: true };
    kept.push(run);
    used += run.bytes;
  }
  return { kept, omitted: false };
};

export const parseSkipJobLog = (
  log: string,
  maxMatches = SKIP_REPORT_MAX_MATCHES,
): { readonly tests: readonly LoggedTest[]; readonly incomplete: boolean; readonly capped: boolean } => {
  const parsed = parseBunTestLog(log, { maxMatches, onOverflow: "stop" });
  return { tests: parsed.tests, incomplete: parsed.incomplete, capped: parsed.capped };
};

const matchesAllowlist = (entry: ExpectedSkip, file: string, name: string): boolean =>
  entry.file === file && (entry.name === undefined || entry.name === name);

const lastSkip = (
  jobs: readonly SkipReportJobResult[],
  file: string,
  name: string,
): { readonly job: SkipReportJobResult; readonly reason: string | undefined } | undefined => {
  let latest: { readonly job: SkipReportJobResult; readonly reason: string | undefined } | undefined;
  for (const job of jobs) {
    for (const test of job.tests) {
      if (test.file !== file || test.name !== name || test.status !== "skip") continue;
      if (latest === undefined || job.createdAtMs > latest.job.createdAtMs)
        latest = { job, reason: test.skipReason };
    }
  }
  return latest;
};

const reported = (
  file: string,
  name: string,
  jobs: readonly SkipReportJobResult[],
): ReportedSkip | undefined => {
  const skip = lastSkip(jobs, file, name);
  if (skip === undefined) return undefined;
  return {
    file,
    name,
    reason: skip.reason,
    lastJobName: skip.job.jobName,
    lastRunId: skip.job.runId,
    lastCreatedAtMs: skip.job.createdAtMs,
  };
};

const compareReported = (a: ReportedSkip, b: ReportedSkip): number =>
  a.file.localeCompare(b.file) || a.name.localeCompare(b.name);

const compareStale = (a: StaleAllowlist, b: StaleAllowlist): number =>
  a.file.localeCompare(b.file) || (a.name ?? "").localeCompare(b.name ?? "") || a.kind.localeCompare(b.kind);

export const classifySkippedTests = (input: {
  readonly jobs: readonly SkipReportJobResult[];
  readonly owners: ReadonlyMap<string, readonly JobBinding[]>;
  readonly expectedSkips?: readonly ExpectedSkip[];
  readonly asOfMs?: number;
}): SkipReportModel => {
  const expectedSkips = input.expectedSkips ?? [];
  const appeared = new Map<
    string,
    { readonly file: string; readonly name: string; passFail: boolean; skip: boolean }
  >();
  for (const job of input.jobs) {
    for (const test of job.tests) {
      const key = testKey(test.file, test.name);
      const current = appeared.get(key) ?? {
        file: test.file,
        name: test.name,
        passFail: false,
        skip: false,
      };
      appeared.set(key, {
        ...current,
        passFail: current.passFail || test.status === "pass" || test.status === "fail",
        skip: current.skip || test.status === "skip",
      });
    }
  }

  const ownersComplete = (file: string): boolean => {
    const owners = input.owners.get(file) ?? [];
    if (owners.length === 0) return false;
    return owners.every((owner) =>
      input.jobs.some(
        (job) => job.workflow === owner.workflow && job.jobId === owner.job && !job.incomplete && !job.capped,
      ),
    );
  };
  const owningJobsClean = (file: string): boolean => {
    const owners = input.owners.get(file) ?? [];
    return input.jobs
      .filter((job) => owners.some((owner) => owner.workflow === job.workflow && owner.job === job.jobId))
      .every((job) => !job.incomplete && !job.capped);
  };

  const neverRan: ReportedSkip[] = [];
  const unknown: ReportedSkip[] = [];
  for (const test of appeared.values()) {
    if (!test.skip || test.passFail) continue;
    const item = reported(test.file, test.name, input.jobs);
    if (item === undefined) continue;
    if (ownersComplete(test.file) && owningJobsClean(test.file)) neverRan.push(item);
    else unknown.push(item);
  }

  const allowlisted = neverRan.filter(
    (item) => !expectedSkips.some((entry) => matchesAllowlist(entry, item.file, item.name)),
  );

  const staleAllowlist: StaleAllowlist[] = [];
  for (const entry of expectedSkips) {
    const start =
      entry.windowDays === undefined || input.asOfMs === undefined
        ? undefined
        : input.asOfMs - entry.windowDays * DAY_MS;
    const inWindow = (job: SkipReportJobResult) => start === undefined || job.createdAtMs >= start;
    const windowJobs = start === undefined ? input.jobs : input.jobs.filter(inWindow);
    let appearedInWindow = false;
    let passFailInWindow = false;
    for (const job of windowJobs) {
      for (const logged of job.tests) {
        if (!matchesAllowlist(entry, logged.file, logged.name)) continue;
        appearedInWindow = true;
        if (logged.status === "pass" || logged.status === "fail") passFailInWindow = true;
      }
    }
    if (passFailInWindow) {
      staleAllowlist.push({ file: entry.file, name: entry.name, reason: entry.reason, kind: "ran" });
    } else if (!appearedInWindow) {
      staleAllowlist.push({ file: entry.file, name: entry.name, reason: entry.reason, kind: "absent" });
    }
  }

  return {
    neverRan: allowlisted.toSorted(compareReported),
    unknown: unknown.toSorted(compareReported),
    staleAllowlist: staleAllowlist.toSorted(compareStale),
  };
};

const skipLine = (item: ReportedSkip): string => {
  const name = reportCode(item.name);
  const last = `last skipped by ${reportCode(item.lastJobName)} in run ${item.lastRunId}`;
  return item.reason === undefined
    ? `- ${name}; ${last}`
    : `- ${name}; skipped (${reportCode(item.reason)}); ${last}`;
};

const groupByFile = (
  items: readonly ReportedSkip[],
): readonly (readonly [string, readonly ReportedSkip[]])[] => {
  const groups = new Map<string, ReportedSkip[]>();
  for (const item of items) {
    const group = groups.get(item.file) ?? [];
    group.push(item);
    groups.set(item.file, group);
  }
  return [...groups.entries()].toSorted(([a], [b]) => a.localeCompare(b));
};

const renderGroups = (items: readonly ReportedSkip[]): readonly string[] =>
  groupByFile(items).flatMap(([file, tests]) => [`### ${reportCode(file)}`, "", ...tests.map(skipLine), ""]);

const staleLine = (entry: StaleAllowlist): string => {
  const target =
    entry.name === undefined
      ? reportCode(entry.file)
      : `${reportCode(entry.file)} (${reportCode(entry.name)})`;
  const detail =
    entry.kind === "ran"
      ? "allowlisted as skipped but the test ran"
      : "allowlisted as skipped but did not appear";
  return `- ${target}; ${detail}`;
};

export const renderSkipReport = (
  model: SkipReportModel,
  options: {
    readonly asOfMs: number;
    readonly windowDays: number;
    readonly notes?: readonly string[];
    readonly maxNeverRan?: number;
  },
): string => {
  const end = new Date(options.asOfMs).toISOString().slice(0, 10);
  const start = new Date(options.asOfMs - options.windowDays * DAY_MS).toISOString().slice(0, 10);
  const omitted =
    options.maxNeverRan !== undefined && model.neverRan.length > options.maxNeverRan
      ? model.neverRan.length - options.maxNeverRan
      : 0;
  const neverRan = omitted > 0 ? model.neverRan.slice(0, options.maxNeverRan) : model.neverRan;
  const notes = [
    ...(options.notes ?? []),
    ...(omitted > 0
      ? [`Issue body truncated; ${omitted} additional never-ran tests are in the step summary.`]
      : []),
  ];
  const sections: string[] = [
    "# CI skip report",
    "",
    `One successful \`${MAIN_BRANCH}\` run per day per workflow from ${start} to ${end} (default ${options.windowDays} days).`,
    "",
  ];
  if (neverRan.length === 0 && model.unknown.length === 0 && model.staleAllowlist.length === 0) {
    sections.push("No tests were skipped in every collected job that reached them.", "");
  }
  if (neverRan.length > 0) {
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
      "Appeared as skipped, but an owning job log was incomplete or hit the parse cap.",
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
  if (notes.length > 0) {
    sections.push("## Notes", "", ...notes.map((note) => `- ${note}`), "");
  }
  return sections.join("\n");
};

export const GITHUB_ISSUE_BODY_LIMIT = 65_536;

export const fitSkipReportIssue = (
  model: SkipReportModel,
  options: {
    readonly asOfMs: number;
    readonly windowDays: number;
    readonly notes?: readonly string[];
    readonly marker: string;
    readonly limit?: number;
  },
): { readonly report: string; readonly body: string } => {
  const render = (maxNeverRan?: number) =>
    renderSkipReport(model, {
      asOfMs: options.asOfMs,
      windowDays: options.windowDays,
      ...(options.notes === undefined ? {} : { notes: options.notes }),
      ...(maxNeverRan === undefined ? {} : { maxNeverRan }),
    });
  const report = render();
  const limit = options.limit ?? GITHUB_ISSUE_BODY_LIMIT;
  let maxNeverRan = model.neverRan.length;
  let issueReport = report;
  while (`${options.marker}\n${issueReport}`.length > limit && maxNeverRan > 0) {
    maxNeverRan = Math.max(0, Math.floor(maxNeverRan / 2));
    issueReport = render(maxNeverRan);
  }
  return { report, body: `${options.marker}\n${issueReport}` };
};
