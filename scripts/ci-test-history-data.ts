import * as Schema from "effect/Schema";

import { reportCode } from "./managed-report-issue.ts";
import { compareTestTimings, parseTestTimings } from "./test-timing-data.ts";

export const MAX_JOBS = 100;
export const MAX_RUNS = 100;
export const MAX_MATCHES = 5_000;
const PositiveInt = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
const Label = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512));
const Job = Schema.Struct({
  runId: PositiveInt,
  attempt: PositiveInt,
  jobId: PositiveInt,
  jobName: Label,
  sha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/i)),
  runner: Schema.optionalKey(Label),
  conclusion: Schema.NullOr(Label),
  log: Schema.optionalKey(Label),
  timings: Schema.optionalKey(Label),
});
const Manifest = Schema.Struct({
  version: Schema.Literal(1),
  jobs: Schema.Array(Job),
});

export type HistoryJob = typeof Job.Type;

export const parseHistoryManifest = (input: unknown): readonly HistoryJob[] => {
  const { jobs } = Schema.decodeUnknownSync(Manifest)(input);
  if (jobs.length < 1 || jobs.length > MAX_JOBS) throw new Error(`Provide 1 to ${MAX_JOBS} jobs.`);
  if (new Set(jobs.map((job) => job.jobId)).size !== jobs.length)
    throw new Error("History manifest contains duplicate job IDs.");
  const revisions = new Map<number, string>();
  for (const job of jobs) {
    const revision = job.sha.toLowerCase();
    const previous = revisions.get(job.runId);
    if (previous !== undefined && previous !== revision)
      throw new Error(`Run ${job.runId}: inconsistent manifest SHAs.`);
    revisions.set(job.runId, revision);
  }
  return jobs;
};

export const selectHistoryJobs = (jobs: readonly HistoryJob[], runs: number): readonly HistoryJob[] => {
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > MAX_RUNS)
    throw new Error(`Run limit must be between 1 and ${MAX_RUNS}.`);
  const ordered = jobs.toSorted((a, b) => b.runId - a.runId || b.attempt - a.attempt || a.jobId - b.jobId);
  const selected = new Set([...new Set(ordered.map((job) => job.runId))].slice(0, runs));
  return ordered.filter((job) => selected.has(job.runId));
};

type TestStatus = "pass" | "fail" | "skip" | "todo";
export type LoggedTest = {
  readonly file: string;
  readonly name: string;
  readonly status: TestStatus;
  readonly durationMs: number | undefined;
};

const GroupStart = /^(?:::group::|##\[group\])/;
// Generated guide tests retain variant pairs, e.g. .php=8-3.db=mysql.
const FileHeader = /^((?:\.\/)?[\w@./\\=-]+\.test\.ts):$/;
const Timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z(?:\s|$)/;
const normalizeFile = (path: string): string => path.replaceAll("\\", "/").replace(/^\.\//, "");

const payload = (line: string) => {
  const plain = Bun.stripANSI(line).replace(/\r$/, "");
  // gh run view --log adds job and step columns; raw job logs only add timestamps.
  const columns = plain.split("\t", 3);
  if (columns.length === 3 && Timestamp.test(columns[2] ?? "")) {
    return {
      line: plain.slice((columns[0]?.length ?? 0) + (columns[1]?.length ?? 0) + 2).replace(Timestamp, ""),
      step: columns.slice(0, 2).join("\t"),
      job: columns[0],
    };
  }
  return { line: plain.replace(Timestamp, ""), step: undefined, job: undefined };
};

const queryMatcher = (query: string) => {
  const file = query.endsWith(".test.ts") ? normalizeFile(query) : undefined;
  const needle = query.toLowerCase();
  return {
    file,
    matches: (test: Pick<LoggedTest, "file" | "name">) =>
      file !== undefined ? test.file === file : test.name.toLowerCase().includes(needle),
  };
};

export const historyFileQuery = (query: string): string | undefined => queryMatcher(query).file;

export const parseBunTestLog = (
  log: string,
  options: {
    readonly expectedJob?: string;
    readonly query?: string;
    readonly maxMatches?: number;
    /** `incomplete` keeps names of any length and, past `maxMatches`, stops and reports the log as incomplete. */
    readonly onLimit?: "throw" | "incomplete";
  } = {},
): { readonly tests: readonly LoggedTest[]; readonly incomplete: boolean; readonly recognized: number } => {
  const { expectedJob, query, maxMatches = MAX_MATCHES, onLimit = "throw" } = options;
  const matches = query === undefined ? () => true : queryMatcher(query).matches;
  const tests: LoggedTest[] = [];
  // A unit test can print a child Bun run. Keep the outer file attribution,
  // but do not count the nested fixture's results as CI test executions.
  const sessions: { file: string | undefined; recap: boolean }[] = [];
  let previousStep: string | undefined;
  let incomplete = false;
  let recognized = 0;
  let observedJob: string | undefined;
  // Bun can flush a run's first file group before its own version header.
  let earlyFile: string | undefined;
  for (const raw of log.split("\n")) {
    const { line, step, job } = payload(raw);
    if (job !== undefined) {
      if (
        (observedJob !== undefined && observedJob !== job) ||
        (expectedJob !== undefined && expectedJob !== job)
      )
        throw new Error("Bun log contains job columns that do not match one manifest job.");
      observedJob = job;
    }
    if (step !== previousStep) {
      if (sessions.length > 0) incomplete = true;
      sessions.length = 0;
      earlyFile = undefined;
      previousStep = step;
    }
    if (/^bun test v\d/.test(line)) {
      if (sessions.at(-1)?.recap) {
        incomplete = true;
        sessions.pop();
      }
      sessions.push({ file: sessions.length === 0 ? earlyFile : undefined, recap: false });
      earlyFile = undefined;
      continue;
    }
    const session = sessions.at(-1);
    if (!session) {
      const group = GroupStart.exec(line);
      const header = group === null ? undefined : FileHeader.exec(line.slice(group[0].length))?.[1];
      if (header !== undefined) earlyFile = normalizeFile(header);
      else if (line.trim() !== "") earlyFile = undefined;
      continue;
    }
    if (/^Ran \d+ tests? across /.test(line)) {
      sessions.pop();
      continue;
    }
    if (/^\s*\d+ tests? (?:failed|skipped|todo):|^\s*\d+ (?:pass|fail|skip|todo)\s*$/.test(line)) {
      session.recap = true;
      continue;
    }
    if (session.recap || sessions.length !== 1) continue;
    if (line === "::endgroup::" || line === "##[endgroup]") {
      session.file = undefined;
      continue;
    }
    // Bun groups each file in Actions logs. Both group starts and file-like
    // headers are attribution boundaries, even when we cannot parse the path.
    const group = GroupStart.exec(line);
    const candidate = group === null ? line : line.slice(group[0].length);
    const result = /^\((pass|fail|skip|todo)\) (.+)$/.exec(line);
    const fileLike = result === null && /[._](?:test|spec)\.[cm]?[jt]sx?:$/.test(candidate);
    if (group !== null || fileLike) {
      const header = FileHeader.exec(candidate);
      session.file = header?.[1] === undefined ? undefined : normalizeFile(header[1]);
      if (fileLike && session.file === undefined) incomplete = true;
      continue;
    }
    const file = session.file;
    if (!result?.[1] || !result[2]) continue;
    if (!file) {
      incomplete = true;
      continue;
    }
    const status = result[1] as TestStatus;
    const timing = /^(.*) \[((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?)(ms|s)\]$/.exec(result[2]);
    const duration =
      timing?.[2] === undefined
        ? undefined
        : Number(timing[2].replaceAll(",", "")) * (timing[3] === "s" ? 1000 : 1);
    const name = timing?.[1] ?? result[2];
    recognized++;
    if (!matches({ file, name })) continue;
    if (onLimit === "throw" && name.length > 2048)
      throw new Error("Bun test name exceeds the reporting limit.");
    if (tests.length >= maxMatches) {
      if (onLimit === "throw")
        throw new Error(`More than ${maxMatches} matches; narrow the query or run limit.`);
      incomplete = true;
      break;
    }
    tests.push({
      file,
      name,
      status,
      durationMs: duration !== undefined && Number.isFinite(duration) ? duration : undefined,
    });
  }
  return { tests, incomplete: incomplete || sessions.length > 0, recognized };
};

export const parseHistoryTimings = (input: unknown, job: HistoryJob): ReadonlyMap<string, number> => {
  const { revision } = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.String }))(input);
  if (revision.toLowerCase() !== job.sha.toLowerCase())
    throw new Error(`Job ${job.jobId}: timing artifact revision does not match manifest SHA.`);
  return parseTestTimings(input, `job ${job.jobId}`);
};

export type HistoryEvidence = {
  readonly job: HistoryJob;
  readonly tests?: readonly LoggedTest[];
  readonly timings?: ReadonlyMap<string, number>;
  readonly missing: readonly string[];
};

const ms = (value: number | undefined) => (value === undefined ? "—" : value.toFixed(2));
const code = (value: string) => reportCode(value, { table: true });

export const renderTestHistory = (
  query: string,
  evidence: readonly HistoryEvidence[],
  baseline?: { readonly files: ReadonlyMap<string, number>; readonly label: string },
): string => {
  const rows: string[] = [];
  const diagnostics: string[] = [];
  const { file: target, matches } = queryMatcher(query);
  let matchedJobs = 0;
  for (const { job, tests, timings, missing } of evidence) {
    const compared = timings && baseline ? compareTestTimings(timings, baseline.files) : undefined;
    const median = compared?.median;
    const cohort =
      compared === undefined || median === undefined
        ? "—"
        : `${median.toFixed(2)}x (${compared.comparableFiles} files)${compared.degraded ? ", potentially degraded" : compared.comparableFiles < 10 ? ", insufficient sample" : ""}`;
    const identity = `| ${job.runId} | ${job.attempt} | ${job.jobId} | ${code(job.jobName)} | ${code(job.sha)} | ${code(job.conclusion ?? "unknown")} |`;
    const before = rows.length;
    if (target !== undefined && timings?.has(target)) {
      const expected = baseline?.files.get(target);
      const elapsed = timings.get(target);
      rows.push(
        `${identity} ${code(target)} | file wall time | — | ${ms(elapsed)} | ${ms(expected)} | ${cohort} |`,
      );
    }
    for (const test of tests ?? []) {
      if (!matches(test)) continue;
      rows.push(
        `${identity} ${code(test.file)} | ${code(test.name)} | ${test.status} | ${ms(test.durationMs)} | — | ${cohort} |`,
      );
      if (rows.length > MAX_MATCHES)
        throw new Error(`More than ${MAX_MATCHES} matches; narrow the query or run limit.`);
    }
    if (rows.length > MAX_MATCHES)
      throw new Error(`More than ${MAX_MATCHES} matches; narrow the query or run limit.`);
    if (rows.length > before) matchedJobs++;
    if (missing.length > 0 || compared?.degraded) {
      diagnostics.push(
        `- Job ${job.jobId}: ${[...missing, ...(compared?.degraded ? [`Potentially degraded runner ${reportCode(job.runner ?? "unknown")}: ${cohort}`] : [])].join("; ")}.`,
      );
    }
  }
  return [
    `# CI test history: ${reportCode(query)}`,
    "",
    `Examined ${evidence.length} supplied jobs across ${new Set(evidence.map(({ job }) => job.runId)).size} runs; ${matchedJobs} jobs matched.`,
    baseline === undefined ? "No file baseline supplied." : `File baseline: ${reportCode(baseline.label)}.`,
    "",
    "| Run | Attempt | Job ID | Job | SHA | Job conclusion | File | Test / measure | Test outcome | Duration (ms) | File baseline (ms) | Job median ratio |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    ...(rows.length === 0
      ? [
          "",
          "No matching measurements in the supplied evidence. This does not imply the test passed or was selected.",
        ]
      : []),
    "",
    "### Evidence notes",
    "",
    "- Test durations and outcomes come from recognizable top-level Bun result lines; missing durations are unknown, not zero. File wall times come only from timing artifacts and do not establish individual test outcomes.",
    "- Job median ratios use the supplied file baseline; a potentially degraded runner is advisory, not proof of causation. Compare matching job/platform cohorts and baseline provenance.",
    "- Jobs with no match may not have selected the test, or their logs/artifacts may be incomplete. These are supplied runs, not an exhaustive CI search.",
    ...diagnostics,
    "",
  ].join("\n");
};
