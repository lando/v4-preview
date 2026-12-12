import * as Schema from "effect/Schema";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Instant = Schema.DateTimeUtcFromString;
const Conclusion = Schema.NullOr(Schema.String);
const AttemptResponse = Schema.Struct({ conclusion: Conclusion });
const Run = Schema.Struct({
  id: PositiveInt,
  created_at: Instant,
  run_attempt: PositiveInt,
  conclusion: Conclusion,
  head_branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const Job = Schema.Struct({
  id: PositiveInt,
  name: Schema.String,
  conclusion: Conclusion,
  created_at: Schema.optionalKey(Schema.NullOr(Instant)),
  started_at: Schema.NullOr(Instant),
  completed_at: Schema.NullOr(Instant),
  runner_id: Schema.NullOr(Count),
  steps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        started_at: Schema.optionalKey(Schema.NullOr(Instant)),
        completed_at: Schema.optionalKey(Schema.NullOr(Instant)),
        conclusion: Conclusion,
      }),
    ),
  ),
});
const RunPages = Schema.NonEmptyArray(
  Schema.Struct({ total_count: Count, workflow_runs: Schema.Array(Run) }),
);
const JobPages = Schema.NonEmptyArray(Schema.Struct({ total_count: Count, jobs: Schema.Array(Job) }));

export const DAY_MS = 86_400_000;
const CREATED_FILTER_LIMIT = 1_000;
export const RUN_FETCH_CONCURRENCY = 8;

export class CiTimingReportError extends Error {
  override readonly name = "CiTimingReportError";
  constructor(readonly detail: string) {
    super(detail);
  }
}

export type JobTiming = {
  readonly id: number;
  readonly name: string;
  readonly queueMs: number | undefined;
  readonly runMs: number;
};

type Attempt = {
  readonly cancelled: boolean;
  readonly jobs: readonly JobTiming[];
};

export type CiRun = {
  readonly id: number;
  readonly createdAtMs: number;
  readonly headBranch: string | undefined;
  readonly conclusion: string | null;
  readonly attempts: readonly Attempt[];
};

export type CiRunCollection = {
  readonly runs: readonly CiRun[];
  /** Creation times of runs the API kept answering with 502 after retries. */
  readonly unreadable: readonly number[];
};

/** The API still answered 502 after every retry; any other failure is not transient. */
export class GitHubUnavailableError extends Error {
  override readonly name = "GitHubUnavailableError";
}

/** Above this share of unreadable runs in either window, the report would mislead. */
const MAX_UNREADABLE_SHARE = 0.1;
export const REPORT_WINDOW_DAYS = [1, 7] as const;

export type GitHubGet = (args: readonly string[]) => Promise<string>;

export type CollectCiRunsOptions = {
  readonly workflow?: string;
  readonly windowDays?: number;
  readonly branch?: string;
  readonly status?: string;
  readonly unreadableWindows?: readonly number[];
};

const mapBounded = async <A, B>(
  items: readonly A[],
  limit: number,
  run: (item: A) => Promise<B>,
): Promise<B[]> => {
  const results: B[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++) {
      results[index] = await run(items[index] as A);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const jobTiming = (job: typeof Job.Type): JobTiming | undefined => {
  const started = job.started_at?.epochMilliseconds;
  const completed = job.completed_at?.epochMilliseconds;
  if (
    started === undefined ||
    completed === undefined ||
    completed < started ||
    job.conclusion === null ||
    job.conclusion === "skipped" ||
    (job.conclusion === "cancelled" && completed === started)
  ) {
    return undefined;
  }
  // GitHub assigns synthetic start/end times even when no runner executed the job.
  const stepRan = job.steps?.some(
    (step) =>
      step.conclusion !== "skipped" &&
      step.started_at != null &&
      step.completed_at != null &&
      step.completed_at.epochMilliseconds > step.started_at.epochMilliseconds,
  );
  if (!job.runner_id && !stepRan) return undefined;
  const created = job.created_at?.epochMilliseconds;
  return {
    id: job.id,
    name: job.name,
    queueMs: created !== undefined && created <= started ? started - created : undefined,
    runMs: completed - started,
  };
};

function requireCompletePages(
  path: string,
  pages: readonly { readonly total_count: number }[],
  items: readonly { readonly id: number }[],
): void {
  if (
    pages.some((page) => page.total_count !== items.length) ||
    new Set(items.map(({ id }) => id)).size !== items.length
  ) {
    throw new CiTimingReportError(`Incomplete or inconsistent pagination for ${path}; report not published.`);
  }
}

export async function collectCiRuns(
  get: GitHubGet,
  repo: string,
  asOfMs: number,
  options: CollectCiRunsOptions = {},
): Promise<CiRunCollection> {
  const workflow = options.workflow ?? "ci.yml";
  const windowDays = options.windowDays ?? 7;
  const base = `repos/${repo}/actions`;
  const created =
    `${new Date(asOfMs - windowDays * DAY_MS).toISOString()}..${new Date(asOfMs).toISOString()}`.replaceAll(
      ".000Z",
      "Z",
    );
  let runsPath = `${base}/workflows/${workflow}/runs?per_page=100&created=${encodeURIComponent(created)}`;
  if (options.branch !== undefined) runsPath += `&branch=${encodeURIComponent(options.branch)}`;
  if (options.status !== undefined) runsPath += `&status=${encodeURIComponent(options.status)}`;
  const runsPages = Schema.decodeUnknownSync(RunPages)(
    JSON.parse(await get(["api", "--paginate", "--slurp", runsPath])),
  );
  const runs = runsPages.flatMap((page) => page.workflow_runs);
  if (
    runs.length >= CREATED_FILTER_LIMIT ||
    runsPages.some((page) => page.total_count >= CREATED_FILTER_LIMIT)
  ) {
    throw new CiTimingReportError(
      `The ${windowDays}-day ${workflow} search reached GitHub's 1,000-run limit; report not published.`,
    );
  }
  requireCompletePages(runsPath, runsPages, runs);

  // One request per run attempt; serially, a week of runs outlasts the job's time limit.
  const read = await mapBounded(runs, RUN_FETCH_CONCURRENCY, async (run): Promise<CiRun | number> => {
    const createdAtMs = run.created_at.epochMilliseconds;
    try {
      const attempts: Attempt[] = [];
      for (let number = 1; number <= run.run_attempt; number++) {
        const path = `${base}/runs/${run.id}/attempts/${number}`;
        const conclusion =
          number === run.run_attempt
            ? run.conclusion
            : Schema.decodeUnknownSync(AttemptResponse)(JSON.parse(await get(["api", path]))).conclusion;
        const pages = Schema.decodeUnknownSync(JobPages)(
          JSON.parse(await get(["api", "--paginate", "--slurp", `${path}/jobs?per_page=100`])),
        );
        const jobs = pages.flatMap((page) => page.jobs);
        requireCompletePages(`${path}/jobs`, pages, jobs);
        attempts.push({
          cancelled: conclusion === "cancelled",
          jobs: jobs.flatMap((job) => jobTiming(job) ?? []),
        });
      }
      return {
        id: run.id,
        createdAtMs,
        headBranch: run.head_branch ?? undefined,
        conclusion: run.conclusion,
        attempts,
      };
    } catch (error) {
      if (!(error instanceof GitHubUnavailableError)) throw error;
      console.error(`Skipping run ${run.id}: ${error.message}`);
      return createdAtMs;
    }
  });
  const collected = read.filter((entry): entry is CiRun => typeof entry !== "number");
  const unreadable = read.filter((entry): entry is number => typeof entry === "number");
  const unreadableWindows = options.unreadableWindows ?? REPORT_WINDOW_DAYS;
  for (const days of unreadableWindows) {
    const start = asOfMs - days * DAY_MS;
    const inWindow = (createdAtMs: number) => createdAtMs >= start && createdAtMs <= asOfMs;
    const listed = runs.filter((run) => inWindow(run.created_at.epochMilliseconds)).length;
    const missing = unreadable.filter(inWindow).length;
    if (missing > listed * MAX_UNREADABLE_SHARE) {
      throw new CiTimingReportError(
        `${missing} of ${listed} CI runs in the last ${days} day(s) could not be read; report not published.`,
      );
    }
  }
  return { runs: collected, unreadable };
}
