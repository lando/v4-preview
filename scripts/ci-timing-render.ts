import { type CiRunCollection, DAY_MS, type JobTiming, REPORT_WINDOW_DAYS } from "./ci-timing-source.ts";
import { reportCode } from "./managed-report-issue.ts";

type Percentiles = {
  readonly count: number;
  readonly p50: number | undefined;
  readonly p90: number | undefined;
};

const percentiles = (samples: readonly number[]): Percentiles => {
  const sorted = samples.toSorted((a, b) => a - b);
  return {
    count: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p90: sorted[Math.ceil(sorted.length * 0.9) - 1],
  };
};
const minutes = (ms: number | undefined): string => (ms === undefined ? "—" : (ms / 60_000).toFixed(2));

function renderWindow(
  { runs, unreadable }: CiRunCollection,
  days: (typeof REPORT_WINDOW_DAYS)[number],
  asOfMs: number,
): readonly string[] {
  const start = asOfMs - days * DAY_MS;
  const inWindow = (createdAtMs: number) => createdAtMs >= start && createdAtMs <= asOfMs;
  const cohort = runs.filter((run) => inWindow(run.createdAtMs));
  const missing = unreadable.filter(inWindow).length;
  const reruns = cohort.filter((run) => run.attempts.length > 1).length;
  const attempts = cohort.flatMap((run) => run.attempts);
  const cancelled = attempts.filter((attempt) => attempt.cancelled);
  const cancelledMs = cancelled.flatMap((attempt) => attempt.jobs).reduce((sum, job) => sum + job.runMs, 0);
  const jobs = attempts.flatMap((attempt) => attempt.jobs);
  const byName = new Map<string, JobTiming[]>();
  for (const job of jobs) {
    const samples = byName.get(job.name) ?? [];
    samples.push(job);
    byName.set(job.name, samples);
  }
  return [
    `## Last ${days === 1 ? "24 hours" : "7 days"}`,
    "",
    `- Workflow runs: ${cohort.length}; attempts: ${attempts.length}`,
    ...(missing === 0 ? [] : [`- Excluded runs: ${missing} (the GitHub API answered 502 after every retry)`]),
    `- Rerun rate: ${reruns}/${cohort.length} (${cohort.length === 0 ? "—" : `${((100 * reruns) / cohort.length).toFixed(1)}%`})`,
    `- Cancelled attempts: ${cancelled.length}; runner-job minutes: ${minutes(cancelledMs)}`,
    "",
    "| Job | Queue samples | Queue p50 (min) | Queue p90 (min) | Run samples | Run p50 (min) | Run p90 (min) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...Array.from(byName.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, samples]) => {
        const queue = percentiles(samples.flatMap((job) => job.queueMs ?? []));
        const run = percentiles(samples.map((job) => job.runMs));
        return `| ${reportCode(name, { table: true })} | ${queue.count} | ${minutes(queue.p50)} | ${minutes(queue.p90)} | ${run.count} | ${minutes(run.p50)} | ${minutes(run.p90)} |`;
      }),
    ...(jobs.length === 0
      ? ["", "No completed job executions in this window."]
      : [
          "",
          "### Slowest job executions",
          "",
          ...jobs
            .toSorted((a, b) => b.runMs - a.runMs || a.id - b.id)
            .slice(0, 5)
            .map((job) => `- ${minutes(job.runMs)} min: ${reportCode(job.name)} (job ${job.id})`),
        ]),
    "",
  ];
}

export function renderCiTimingReport(collection: CiRunCollection, asOfMs: number): string {
  return [
    "# CI timing report",
    "",
    `Window end: ${new Date(asOfMs).toISOString()}.`,
    "",
    ...REPORT_WINDOW_DAYS.flatMap((days) => renderWindow(collection, days, asOfMs)),
    "## Definitions",
    "",
    "- Windows select unique `ci.yml` workflow runs by their original creation time, across all branches and triggers. All attempts observed during collection for those run IDs are included, including previous attempts of a rerun.",
    "- Rerun rate is the share of run IDs with more than one attempt. Runs still in progress count in that denominator, but unfinished jobs do not contribute times.",
    "- Queue = job start minus job creation; run = job completion minus job start. Percentiles use nearest rank over completed job executions grouped by exact job name. A missing or out-of-order creation time omits only that queue sample.",
    "- Skipped jobs, zero-length cancellations, and jobs with neither a runner ID nor a timed, non-skipped step are excluded as possible no-execution placeholders.",
    "- Cancelled-attempt minutes add execution time of all measured jobs in cancelled workflow attempts, even successful jobs in those attempts. Parallel jobs are additive; this is not elapsed or billable time.",
    "",
  ].join("\n");
}
