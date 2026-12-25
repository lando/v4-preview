import * as Schema from "effect/Schema";
import { mapBounded } from "./ci-timing-source.ts";
import {
  type Evidence,
  type FinishedRun,
  type Issue,
  type PullEvidence,
  type Run,
  type Stack,
  classifyAutomation,
  classifyStack,
  selectHeadRun,
} from "./idle-pr-report-data.ts";
import { type Repository, openPulls, optional, pullDetails, rest } from "./idle-pr-report-github.ts";
import {
  AttemptJobs,
  Comparison,
  OpenIssues,
  type Pull,
  Ref,
  RelatedPulls,
  Runs,
  Workflow,
} from "./idle-pr-report-wire.ts";

const RUN_PAGE_SIZE = 50;
const TARGET_RUN_LIMIT = 5;

const workflowRuns = (slug: string, query: URLSearchParams) =>
  optional(() => rest(Runs, `repos/${slug}/actions/workflows/ci.yml/runs?${query}`));

async function ciRuns(slug: string, pr: Pull, scope: "head" | "branch"): Promise<Evidence<Run>> {
  const query = new URLSearchParams({
    branch: pr.headRefName,
    per_page: String(RUN_PAGE_SIZE),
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
    if (result.total_count <= page * RUN_PAGE_SIZE)
      return { state: uncertain ? "unknown" : "complete", items };
    if (result.workflow_runs.length < RUN_PAGE_SIZE) return { state: "unknown", items };
  }
  return { state: "truncated", items };
}

async function completedAt(slug: string, runId: number, attempt: number) {
  const result = await optional(() =>
    rest(AttemptJobs, `repos/${slug}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`),
  );
  if (result === null) return { state: "unknown" } as const;
  if (result.total_count > 100) return { state: "truncated" } as const;
  const times = result.jobs.flatMap((job) => job.completed_at ?? []);
  const latest = times.sort().at(-1);
  if (latest === undefined || times.length !== result.total_count || times.length !== result.jobs.length) {
    return { state: "unknown" } as const;
  }
  return { state: "complete", at: latest } as const;
}

async function targetSuccesses(slug: string, branch: string): Promise<Evidence<FinishedRun>> {
  const result = await workflowRuns(
    slug,
    new URLSearchParams({ branch, status: "success", per_page: String(TARGET_RUN_LIMIT) }),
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
  if (result.total_count > TARGET_RUN_LIMIT || attempts.some(({ time }) => time.state === "truncated")) {
    return { state: "truncated", items };
  }
  return { state: result.total_count === items.length ? "complete" : "unknown", items };
}

const compare = (slug: string, from: string, to: string) =>
  optional(() => rest(Comparison, `repos/${slug}/compare/${from}...${to}?per_page=1`));

async function targetEvidence(slug: string, pr: Pull, targetSha: string | null) {
  const unknown = { behind: null, targetOverlap: { state: "unknown", items: [] }, limits: [] } as const;
  if (targetSha === null) return unknown;
  if (targetSha === pr.headRefOid) return { ...unknown, behind: 0, targetOverlap: "not-applicable" } as const;
  const forward = await compare(slug, targetSha, pr.headRefOid);
  if (forward === null) return unknown;
  const behind = forward.behind_by;
  if (behind === 0 || forward.ahead_by === 0) {
    return { ...unknown, behind, targetOverlap: "not-applicable" } as const;
  }
  const reverse = await compare(slug, pr.headRefOid, targetSha);
  if (reverse?.merge_base_commit.sha !== forward.merge_base_commit.sha || !forward.files || !reverse.files) {
    return { ...unknown, behind };
  }
  // Compare returns at most 300 files across all pages, on the first page only.
  const capped = forward.files.length >= 300 || reverse.files.length >= 300;
  const names = (files: typeof forward.files) =>
    files.flatMap((file) =>
      file.previous_filename ? [file.filename, file.previous_filename] : [file.filename],
    );
  const targetPaths = new Set(names(reverse.files));
  return {
    behind,
    targetOverlap: {
      state: capped ? "truncated" : "complete",
      items: [...new Set(names(forward.files).filter((path) => targetPaths.has(path)))].sort(),
    },
    limits: capped ? ["compare files (300 per side)"] : [],
  } as const;
}

type StackContext = {
  readonly repo: Repository;
  readonly pr: Pull;
  readonly defaultBranch: string | null;
  readonly details: Awaited<ReturnType<typeof pullDetails>>;
  readonly headRuns: Evidence<Run>;
  readonly behind: number | null;
};

async function stackEvidence({
  repo,
  pr,
  defaultBranch,
  details,
  headRuns,
  behind,
}: StackContext): Promise<Stack> {
  if (defaultBranch === null) return { state: "unknown" };
  const { retarget } = details;
  const onDefault = pr.baseRefName === defaultBranch;
  if (
    onDefault &&
    (retarget?.currentRefName !== pr.baseRefName || retarget.previousRefName === defaultBranch)
  ) {
    return { state: details.timeline.state === "complete" ? "none" : "unknown" };
  }
  const branch = onDefault && retarget ? retarget.previousRefName : pr.baseRefName;
  const query = new URLSearchParams({ state: "all", head: `${repo.owner}:${branch}`, per_page: "2" });
  const candidates = await optional(() => rest(RelatedPulls, `repos/${repo.slug}/pulls?${query}`));
  const beforeRetarget = retarget?.createdAt;
  const sameHeadBeforeRetarget =
    beforeRetarget !== undefined &&
    (details.timeline.items.some(
      (item) => item.kind === "head-force-push" && item.sha === pr.headRefOid && item.at <= beforeRetarget,
    ) ||
      headRuns.items.some((run) => run.createdAt <= beforeRetarget));
  return classifyStack({
    branch,
    candidates,
    placement: onDefault ? { state: "retargeted", behind, sameHeadBeforeRetarget } : { state: "current" },
  });
}

async function openIssues(
  slug: string,
): Promise<Evidence<{ readonly title: string; readonly issue: Issue }>> {
  const items: { title: string; issue: Issue }[] = [];
  const query = new URLSearchParams({
    q: `repo:${slug} is:issue is:open in:title "automation failure"`,
    per_page: "100",
  });
  let incomplete = false;
  for (let page = 1; page <= 3; page++) {
    query.set("page", String(page));
    const issues = await optional(() => rest(OpenIssues, `search/issues?${query}`));
    if (issues === null) return { state: "unknown", items };
    incomplete ||= issues.incomplete_results;
    for (const issue of issues.items) {
      if (issue.state === "open") {
        items.push({ title: issue.title, issue: { number: issue.number, repository: slug, state: "OPEN" } });
      }
    }
    if (issues.total_count <= page * 100) return { state: incomplete ? "unknown" : "complete", items };
    if (issues.items.length < 100) return { state: "unknown", items };
  }
  return { state: "truncated", items };
}

async function workflowNames(): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const names = new Map<string, Set<string>>();
  const cwd = `${import.meta.dirname}/../.github/workflows`;
  for await (const path of new Bun.Glob("*.yml").scan({ cwd })) {
    const yaml = Bun.YAML.parse(
      await Bun.file(new URL(`../.github/workflows/${path}`, import.meta.url)).text(),
    );
    const result = Schema.decodeUnknownResult(Workflow)(yaml);
    if (result._tag === "Failure") continue;
    for (const job of Object.values(result.success.jobs)) {
      const { branch, name } = job.with ?? {};
      if (job.uses !== "./.github/workflows/_maintenance.yml" || !branch || !name) continue;
      const workflows = names.get(branch) ?? new Set<string>();
      workflows.add(name);
      names.set(branch, workflows);
    }
  }
  return names;
}

export async function collectPulls(repo: Repository): Promise<Evidence<PullEvidence>> {
  const list = await openPulls(repo);
  const isRolling = (pr: Pull) =>
    pr.headRepository?.nameWithOwner.toLowerCase() === repo.slug.toLowerCase() &&
    pr.headRefName.startsWith("automation/");
  const [issues, names] = list.items.some(isRolling)
    ? await Promise.all([openIssues(repo.slug), workflowNames()])
    : [null, null];
  const targets = new Map<string, Promise<string | null>>();
  const successes = new Map<string, ReturnType<typeof targetSuccesses>>();
  return {
    state: list.state,
    items: await mapBounded(list.items, 4, async (pr): Promise<PullEvidence> => {
      const target =
        targets.get(pr.baseRefName) ??
        optional(
          async () =>
            (await rest(Ref, `repos/${repo.slug}/git/ref/heads/${encodeURIComponent(pr.baseRefName)}`)).object
              .sha,
        );
      targets.set(pr.baseRefName, target);
      const [targetSha, details, headRuns] = await Promise.all([
        target,
        pullDetails(repo, pr),
        ciRuns(repo.slug, pr, "head"),
      ]);
      const [comparison, branchRuns] = await Promise.all([
        targetEvidence(repo.slug, pr, targetSha),
        headRuns.items.length ? ({ state: "complete", items: [] } as const) : ciRuns(repo.slug, pr, "branch"),
      ]);
      const selected = selectHeadRun(headRuns, pr.headRefOid);
      const failed = selected?.status === "completed" && selected.conclusion === "failure" ? selected : null;
      const recovery =
        failed && (successes.get(pr.baseRefName) ?? targetSuccesses(repo.slug, pr.baseRefName));
      if (recovery) successes.set(pr.baseRefName, recovery);
      const [finished, passed] = await Promise.all([
        failed ? completedAt(repo.slug, failed.id, failed.attempt) : null,
        recovery,
      ]);
      const workflows = names?.get(pr.headRefName);
      const automation = classifyAutomation({
        rolling: isRolling(pr),
        workflow: workflows?.size === 1 ? (workflows.values().next().value ?? null) : null,
        issues,
      });
      const stack = await stackEvidence({
        repo,
        pr,
        details,
        headRuns,
        defaultBranch: list.defaultBranch,
        behind: comparison.behind,
      });
      return {
        number: pr.number,
        title: pr.title,
        draft: pr.isDraft,
        author: pr.author?.login ?? null,
        openedAt: pr.createdAt,
        headSha: pr.headRefOid,
        baseBranch: pr.baseRefName,
        recordedBaseSha: pr.baseRefOid,
        targetSha,
        mergeability: pr.mergeable,
        timeline: details.timeline,
        issues: details.issues,
        headRuns,
        branchRuns,
        targetCi: passed && {
          failedCompletedAt: finished?.state === "complete" ? finished.at : null,
          successes: passed,
        },
        stack,
        automation,
        ...comparison,
        limits: [
          ...comparison.limits,
          ...(details.timeline.state === "truncated" ? ["timeline (3 pages)"] : []),
          ...(details.issues.state === "truncated" ? ["closing issues (50)"] : []),
          ...(headRuns.state === "truncated" ? ["exact-head ci runs (100)"] : []),
          ...(branchRuns.state === "truncated" ? ["branch ci runs (50)"] : []),
          ...(isRolling(pr) && issues?.state === "truncated"
            ? ["automation failure issue search (300)"]
            : []),
          ...(passed?.state === "truncated" ? ["target ci (5 successful runs, 100 jobs per attempt)"] : []),
          ...(finished?.state === "truncated" ? ["failing head ci (100 jobs)"] : []),
        ],
      };
    }),
  };
}
