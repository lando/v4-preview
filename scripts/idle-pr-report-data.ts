import { DAY_MS, type Run, type TargetCiEvidence, ciSummary, targetRecovery } from "./idle-pr-report-ci.ts";

export type Evidence<T> =
  | { readonly state: "complete" | "truncated"; readonly items: readonly T[] }
  | { readonly state: "unknown"; readonly items: readonly T[] };

export type Actor = { readonly login: string; readonly type: string };
export type Activity =
  | {
      readonly kind: "commit";
      readonly at: string;
      readonly sha: string;
      readonly parents: number;
      readonly changed: boolean | null;
    }
  | {
      readonly kind: "comment" | "review";
      readonly at: string;
      readonly actor: Actor | null;
      readonly association: string;
    }
  | { readonly kind: "head-force-push"; readonly at: string; readonly sha: string };

export type Issue = {
  readonly number: number;
  readonly repository: string;
  readonly state: "OPEN" | "CLOSED";
};
export type Stack =
  | { readonly state: "merged" | "closed"; readonly number: number; readonly branch: string }
  | { readonly state: "none" | "unknown" };
export type Automation =
  | { readonly state: "blocked"; readonly workflow: string; readonly issue: Issue }
  | { readonly state: "clear" | "not-applicable" | "unknown" };

type StackCandidate = {
  readonly number: number;
  readonly closed_at: string | null;
  readonly merged_at: string | null;
};

export function classifyStack(input: {
  readonly branch: string;
  readonly candidates: readonly StackCandidate[] | null;
  readonly placement:
    | { readonly state: "current" }
    | {
        readonly state: "retargeted";
        readonly behind: number | null;
        readonly sameHeadBeforeRetarget: boolean;
      };
}): Stack {
  if (input.candidates === null || input.candidates.length > 1) return { state: "unknown" };
  const parent = input.candidates[0];
  if (parent?.closed_at == null) return { state: "none" };
  if (input.placement.state === "retargeted") {
    if (input.placement.behind === 0) return { state: "none" };
    if (input.placement.behind === null || !input.placement.sameHeadBeforeRetarget)
      return { state: "unknown" };
  }
  return {
    state: parent.merged_at === null ? "closed" : "merged",
    number: parent.number,
    branch: input.branch,
  };
}

export function classifyAutomation(input: {
  readonly rolling: boolean;
  readonly workflow: string | null;
  readonly issues: Evidence<{ readonly title: string; readonly issue: Issue }> | null;
}): Automation {
  if (!input.rolling) return { state: "not-applicable" };
  if (!input.workflow || !input.issues) return { state: "unknown" };
  const failure = input.issues.items
    .filter(({ title, issue }) => title === `${input.workflow} automation failure` && issue.state === "OPEN")
    .sort((a, b) => a.issue.number - b.issue.number)[0];
  if (failure) return { state: "blocked", workflow: input.workflow, issue: failure.issue };
  return { state: input.issues.state === "complete" ? "clear" : "unknown" };
}

export type PullEvidence = {
  readonly number: number;
  readonly title: string;
  readonly draft: boolean;
  readonly author: string | null;
  readonly openedAt: string;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly recordedBaseSha: string;
  readonly targetSha: string | null;
  readonly behind: number | null;
  readonly mergeability: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  readonly timeline: Evidence<Activity>;
  readonly headRuns: Evidence<Run>;
  readonly branchRuns: Evidence<Run>;
  readonly targetCi: TargetCiEvidence | null;
  readonly issues: Evidence<Issue>;
  readonly stack: Stack;
  readonly automation: Automation;
  readonly targetOverlap: Evidence<string> | "not-applicable";
  readonly limits: readonly string[];
};

type ActivityMark = { readonly kind: "commit" | "review" | "discussion"; readonly at: string };
const maintainerAssociations = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const isBot = (actor: Actor | null): boolean =>
  actor?.type === "Bot" || actor?.login.endsWith("[bot]") === true;
const isHuman = (actor: Actor | null): boolean => actor?.type === "User" && !isBot(actor);

function timelineSummary(timeline: Evidence<Activity>) {
  const substantive: ActivityMark[] = [];
  const syncs: { at: string; sha: string }[] = [];
  const bots: string[] = [];
  let uncertain = timeline.state !== "complete";
  for (const item of timeline.items) {
    if (item.kind === "commit") {
      if (item.parents === 2) syncs.push({ at: item.at, sha: item.sha });
      if (item.parents === 1 && item.changed === true) substantive.push({ kind: "commit", at: item.at });
      if (item.parents === 1 && item.changed === null) uncertain = true;
    } else if (item.kind !== "head-force-push") {
      if (isBot(item.actor)) bots.push(item.at);
      else if (isHuman(item.actor)) {
        if (item.kind === "review") substantive.push({ kind: "review", at: item.at });
        else if (maintainerAssociations.has(item.association)) {
          substantive.push({ kind: "discussion", at: item.at });
        }
      } else if (item.kind === "review" || maintainerAssociations.has(item.association)) {
        uncertain = true;
      }
    }
  }
  return {
    lastSubstantive: uncertain
      ? "unknown"
      : (substantive.sort((a, b) => b.at.localeCompare(a.at))[0] ?? null),
    baseSyncs: syncs.sort((a, b) => b.at.localeCompare(a.at)),
    botTraffic: { count: bots.length, latestAt: bots.sort().at(-1) ?? null },
  } as const;
}

function classify(pr: PullEvidence, options: ReportClock) {
  const activity = timelineSummary(pr.timeline);
  const timestamp =
    activity.lastSubstantive === null
      ? pr.openedAt
      : activity.lastSubstantive === "unknown"
        ? null
        : activity.lastSubstantive.at;
  const ageMs = timestamp === null ? null : Math.max(0, options.asOfMs - Date.parse(timestamp));
  const idle = ageMs === null ? "unknown" : ageMs >= options.idleDays * DAY_MS ? "idle" : "active";
  const ci = ciSummary(pr, options.asOfMs);
  const recovery = targetRecovery(pr.targetCi, ci);
  const { timeline, headRuns, branchRuns, issues, targetCi, ...metadata } = pr;
  const linkedIssues = {
    state: issues.state === "complete" ? (issues.items.length ? "linked" : "unlinked") : issues.state,
    items: issues.items,
  } as const;
  const next = (() => {
    if (recovery.state === "likely-fixed-on-target") {
      return {
        priority: -1,
        action: "retest-current-target",
        text: "Re-test against the current target; a PR workflow rerun reuses the original merge commit.",
      };
    }
    if (pr.automation.state === "blocked") {
      return { priority: 0, action: "fix-automation", text: "Resolve the automation failure before review." };
    }
    if (
      !pr.draft &&
      (ci.overdue === true ||
        ci.state === "missing" ||
        ci.state === "stale" ||
        (ci.state === "head" && ci.run.status === "completed" && ci.run.conclusion !== "success"))
    ) {
      return { priority: 1, action: "check-ci", text: "Inspect or rerun ci on the exact head." };
    }
    if (pr.mergeability === "CONFLICTING") {
      return {
        priority: 2,
        action: "resolve-conflicts",
        text: "Reproduce on the target before resolving conflicts.",
      };
    }
    if (pr.stack.state === "merged" || pr.stack.state === "closed") {
      return {
        priority: 3,
        action: "rebase-stack",
        text: "Revalidate and retarget or rebase the stack as a unit.",
      };
    }
    if (pr.targetOverlap !== "not-applicable" && pr.targetOverlap.items.length > 0) {
      return {
        priority: 4,
        action: "check-overlap",
        text: "Reproduce on the target and check the overlapping paths.",
      };
    }
    if (idle === "idle") {
      return {
        priority: 5,
        action: "revalidate",
        text: "Reproduce the premise on the current target, then run focused tests.",
      };
    }
    if (pr.mergeability === "UNKNOWN" || idle === "unknown" || ci.state === "unknown") {
      return {
        priority: 6,
        action: "verify-evidence",
        text: "Refresh or inspect the incomplete GitHub evidence.",
      };
    }
    if (linkedIssues.state === "unlinked") {
      return {
        priority: 7,
        action: "link-issue",
        text: "Use the PR template if a real closing issue exists.",
      };
    }
    return { priority: 8, action: "continue", text: "Keep the current review or draft plan." };
  })();
  return {
    ...metadata,
    ...activity,
    evidence: {
      timeline: timeline.state,
      headRuns: headRuns.state,
      ...(ci.state !== "head" && { branchRuns: branchRuns.state }),
    },
    linkedIssues,
    ci,
    targetCi: recovery,
    idle,
    ageDays: ageMs === null ? null : ageMs / DAY_MS,
    next,
  };
}

type ReportClock = { readonly asOfMs: number; readonly idleDays: number };

export function classifyPulls(pulls: Evidence<PullEvidence>, options: ReportClock) {
  return {
    asOf: new Date(options.asOfMs).toISOString(),
    idleDays: options.idleDays,
    pullList: pulls.state,
    rows: pulls.items
      .map((pr) => classify(pr, options))
      .sort(
        (a, b) =>
          a.next.priority - b.next.priority || (b.ageDays ?? -1) - (a.ageDays ?? -1) || a.number - b.number,
      ),
  };
}
