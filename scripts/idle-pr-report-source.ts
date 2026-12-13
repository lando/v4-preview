import * as Schema from "effect/Schema";
import { mapBounded } from "./ci-timing-source.ts";
import { type Run, selectHeadRun } from "./idle-pr-report-ci.ts";
import { ciRuns, completedAt, targetSuccesses } from "./idle-pr-report-ci-source.ts";
import {
  type Evidence,
  type Issue,
  type PullEvidence,
  type Stack,
  classifyAutomation,
  classifyStack,
} from "./idle-pr-report-data.ts";
import { type Repository, openPulls, optional, pullDetails, rest } from "./idle-pr-report-github.ts";
import { Comparison, OpenIssues, type Pull, Ref, RelatedPulls, Workflow } from "./idle-pr-report-wire.ts";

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
  const { retarget } = details;
  const previous =
    retarget?.currentRefName === pr.baseRefName && retarget.previousRefName !== defaultBranch
      ? retarget.previousRefName
      : null;
  const current = pr.baseRefName !== defaultBranch ? pr.baseRefName : null;
  if (defaultBranch === null) return { state: "unknown" };
  if (previous === null && current === null) {
    return { state: details.timeline.state === "complete" ? "none" : "unknown" };
  }
  const branch = current ?? previous;
  if (branch === null) return { state: "unknown" };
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
    placement:
      current === null ? { state: "retargeted", behind, sameHeadBeforeRetarget } : { state: "current" },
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
