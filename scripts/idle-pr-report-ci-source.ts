import { mapBounded } from "./ci-timing-source.ts";
import type { FinishedRun, Run } from "./idle-pr-report-ci.ts";
import type { Evidence } from "./idle-pr-report-data.ts";
import { optional, rest } from "./idle-pr-report-github.ts";
import { AttemptJobs, type Pull, Runs } from "./idle-pr-report-wire.ts";

const PAGE_SIZE = 50;
const TARGET_RUN_LIMIT = 5;

const workflowRuns = (slug: string, query: URLSearchParams) =>
  optional(() => rest(Runs, `repos/${slug}/actions/workflows/ci.yml/runs?${query}`));

export async function ciRuns(slug: string, pr: Pull, scope: "head" | "branch"): Promise<Evidence<Run>> {
  const query = new URLSearchParams({
    branch: pr.headRefName,
    per_page: String(PAGE_SIZE),
    ...(scope === "head" && { head_sha: pr.headRefOid }),
  });
  const items: Run[] = [];
  let uncertain = false;
  for (let page = 1; page <= (scope === "head" ? 2 : 1); page++) {
    query.set("page", String(page));
    const result = await workflowRuns(slug, query);
    if (result === null) return { state: "unknown", items };
    for (const run of result.workflow_runs) {
      if (run.event !== "pull_request" && run.event !== "workflow_dispatch") continue;
      if (scope === "head" && run.head_sha !== pr.headRefOid) {
        uncertain = true;
        continue;
      }
      if (run.pull_requests?.some(({ number }) => number === pr.number) !== true) {
        if (run.pull_requests?.length && run.event === "pull_request") continue;
        if (run.head_branch !== pr.headRefName) continue;
        if (run.head_repository === null || pr.headRepository === null) {
          uncertain = true;
          continue;
        }
        if (run.head_repository.full_name.toLowerCase() !== pr.headRepository.nameWithOwner.toLowerCase())
          continue;
      }
      if (run.created_at < pr.createdAt) continue;
      items.push({
        id: run.id,
        attempt: run.run_attempt,
        headSha: run.head_sha,
        createdAt: run.created_at,
        status: run.status,
        conclusion: run.conclusion,
      });
    }
    if (result.total_count <= page * PAGE_SIZE) return { state: uncertain ? "unknown" : "complete", items };
    if (result.workflow_runs.length < PAGE_SIZE) return { state: "unknown", items };
  }
  return { state: "truncated", items };
}

export async function completedAt(slug: string, runId: number, attempt: number) {
  const jobs = await optional(() =>
    rest(AttemptJobs, `repos/${slug}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`),
  );
  if (jobs === null || !jobs.total_count) return { state: "unknown" } as const;
  if (jobs.total_count > 100) return { state: "truncated" } as const;
  if (jobs.jobs.length !== jobs.total_count || jobs.jobs.some((job) => job.completed_at === null)) {
    return { state: "unknown" } as const;
  }
  const latest = jobs.jobs
    .flatMap((job) => job.completed_at ?? [])
    .sort()
    .at(-1);
  return latest === undefined
    ? ({ state: "unknown" } as const)
    : ({ state: "complete", at: latest } as const);
}

export async function targetSuccesses(slug: string, branch: string): Promise<Evidence<FinishedRun>> {
  const result = await workflowRuns(
    slug,
    new URLSearchParams({
      branch,
      status: "success",
      per_page: String(TARGET_RUN_LIMIT),
    }),
  );
  if (!result) return { state: "unknown", items: [] };
  const successes = result.workflow_runs.filter(
    (run) =>
      (run.event === "push" || run.event === "workflow_dispatch") &&
      run.head_branch === branch &&
      run.head_repository?.full_name.toLowerCase() === slug.toLowerCase() &&
      run.status === "completed" &&
      run.conclusion === "success",
  );
  const attempts = await mapBounded(successes, 2, async (run) => ({
    run,
    time: await completedAt(slug, run.id, run.run_attempt),
  }));
  const items = attempts.flatMap(({ run, time }) =>
    time.state === "complete" ? [{ id: run.id, headSha: run.head_sha, completedAt: time.at }] : [],
  );
  const state =
    result.total_count > TARGET_RUN_LIMIT || attempts.some(({ time }) => time.state === "truncated")
      ? "truncated"
      : result.total_count !== items.length
        ? "unknown"
        : "complete";
  return { state, items };
}
