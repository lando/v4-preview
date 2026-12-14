export type Evidence<T> = {
  readonly state: "complete" | "truncated" | "unknown";
  readonly items: readonly T[];
};

const DAY_MS = 86_400_000;

export type Run = {
  readonly id: number;
  readonly attempt: number;
  readonly headSha: string;
  readonly createdAt: string;
  readonly status: string | null;
  readonly conclusion: string | null;
};

export type FinishedRun = { readonly id: number; readonly headSha: string; readonly completedAt: string };
type TargetCiEvidence = {
  readonly failedCompletedAt: string | null;
  readonly successes: Evidence<FinishedRun>;
};

const newestFirst = (a: Run, b: Run): number => b.createdAt.localeCompare(a.createdAt) || b.id - a.id;
const needsApproval = (run: Run): boolean =>
  run.status === "action_required" || run.conclusion === "action_required";

function exactHeadRuns(headRuns: Evidence<Run>, sha: string): Run[] {
  return headRuns.items.filter((run) => run.headSha === sha).sort(newestFirst);
}

const preferredRun = (runs: readonly Run[]) => runs.find((run) => !needsApproval(run)) ?? runs[0];

export function selectHeadRun(headRuns: Evidence<Run>, sha: string) {
  return preferredRun(exactHeadRuns(headRuns, sha));
}

function ciSummary(pr: PullEvidence, asOfMs: number) {
  const exact = exactHeadRuns(pr.headRuns, pr.headSha);
  const current = preferredRun(exact);
  const previous = pr.branchRuns.items.filter((run) => run.headSha !== pr.headSha).sort(newestFirst)[0];

  // The committer timestamp does not prove when this SHA became the PR head.
  const headSeenAt =
    [
      ...exact.map((run) => run.createdAt),
      ...pr.timeline.items.flatMap((event) =>
        event.kind === "head-force-push" && event.sha === pr.headSha ? [event.at] : [],
      ),
    ]
      .filter((date) => date >= pr.openedAt)
      .sort()[0] ?? null;
  const completed = exact.some(
    (run) => run.status === "completed" && run.conclusion !== null && !needsApproval(run),
  );
  let overdue: boolean | "unknown" = "unknown";
  if (completed || asOfMs - Date.parse(pr.openedAt) < DAY_MS) overdue = false;
  else if (
    pr.headRuns.state === "complete" &&
    headSeenAt !== null &&
    asOfMs - Date.parse(headSeenAt) >= DAY_MS
  ) {
    overdue = true;
  }
  const timing = { overdue, headSeenAt };
  if (current) return { state: "head", run: current, ...timing } as const;
  if (pr.headRuns.state !== "complete") return { state: "unknown", ...timing } as const;
  if (previous) return { state: "stale", run: previous, ...timing } as const;
  return { state: pr.branchRuns.state === "complete" ? "missing" : "unknown", ...timing } as const;
}

function targetRecovery(evidence: TargetCiEvidence | null, ci: ReturnType<typeof ciSummary>) {
  if (ci.state !== "head" || ci.run.status !== "completed" || ci.run.conclusion !== "failure") {
    return { state: "not-applicable" } as const;
  }
  if (evidence?.failedCompletedAt == null) return { state: "unknown" } as const;
  const { failedCompletedAt, successes } = evidence;
  const success = successes.items
    .filter((run) => run.completedAt > failedCompletedAt)
    .sort((a, b) => b.completedAt.localeCompare(a.completedAt))[0];
  return success
    ? ({ state: "likely-fixed-on-target", failedCompletedAt, success } as const)
    : ({ state: successes.state === "complete" ? "no-newer-success" : "unknown" } as const);
}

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
    activity.lastSubstantive === "unknown" ? null : (activity.lastSubstantive?.at ?? pr.openedAt);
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
    const suggest = <Action extends string>(priority: number, action: Action, text: string) => ({
      priority,
      action,
      text,
    });
    if (recovery.state === "likely-fixed-on-target") {
      return suggest(
        -1,
        "retest-current-target",
        "Re-test against the current target; a PR workflow rerun reuses the original merge commit.",
      );
    }
    if (pr.automation.state === "blocked") {
      return suggest(0, "fix-automation", "Resolve the automation failure before review.");
    }
    if (
      !pr.draft &&
      (ci.overdue === true ||
        ci.state === "missing" ||
        ci.state === "stale" ||
        (ci.state === "head" && ci.run.status === "completed" && ci.run.conclusion !== "success"))
    ) {
      return suggest(1, "check-ci", "Inspect or rerun ci on the exact head.");
    }
    if (pr.mergeability === "CONFLICTING") {
      return suggest(2, "resolve-conflicts", "Reproduce on the target before resolving conflicts.");
    }
    if (pr.stack.state === "merged" || pr.stack.state === "closed") {
      return suggest(3, "rebase-stack", "Revalidate and retarget or rebase the stack as a unit.");
    }
    if (pr.targetOverlap !== "not-applicable" && pr.targetOverlap.items.length > 0) {
      return suggest(4, "check-overlap", "Reproduce on the target and check the overlapping paths.");
    }
    if (idle === "idle") {
      return suggest(5, "revalidate", "Reproduce the premise on the current target, then run focused tests.");
    }
    const incomplete = [
      ...(pr.mergeability === "UNKNOWN" ? ["mergeability"] : []),
      ...(idle === "unknown" ? ["timeline"] : []),
      ...(ci.state === "unknown" ? ["CI"] : []),
    ];
    if (incomplete.length) {
      return suggest(
        6,
        "verify-evidence",
        `Refresh or inspect GitHub evidence for: ${incomplete.join(", ")}.`,
      );
    }
    if (linkedIssues.state === "unlinked") {
      return suggest(7, "link-issue", "Use the PR template if a real closing issue exists.");
    }
    return suggest(8, "continue", "Keep the current review or draft plan.");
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
