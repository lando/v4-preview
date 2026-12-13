import type { Evidence, PullEvidence } from "./idle-pr-report-data.ts";

export const DAY_MS = 86_400_000;

export type Run = {
  readonly id: number;
  readonly attempt: number;
  readonly headSha: string;
  readonly createdAt: string;
  readonly status: string | null;
  readonly conclusion: string | null;
};
export type FinishedRun = { readonly id: number; readonly headSha: string; readonly completedAt: string };
export type TargetCiEvidence = {
  readonly failedCompletedAt: string | null;
  readonly successes: Evidence<FinishedRun>;
};

const newest = (runs: readonly Run[]): readonly Run[] =>
  runs.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id);

export function selectHeadRun(headRuns: Evidence<Run>, sha: string) {
  const exact = newest(headRuns.items.filter((run) => run.headSha === sha));
  return (
    exact.find((run) => run.conclusion !== "action_required" && run.status !== "action_required") ?? exact[0]
  );
}

export function ciSummary(pr: PullEvidence, asOfMs: number) {
  const exact = pr.headRuns.items.filter((run) => run.headSha === pr.headSha);
  const current = selectHeadRun(pr.headRuns, pr.headSha);
  const previous = newest(pr.branchRuns.items.filter((run) => run.headSha !== pr.headSha))[0];
  const selection = current
    ? ({ state: "head", run: current } as const)
    : pr.headRuns.state !== "complete"
      ? ({ state: "unknown" } as const)
      : previous
        ? ({ state: "stale", run: previous } as const)
        : ({ state: pr.branchRuns.state === "complete" ? "missing" : "unknown" } as const);

  // The committer timestamp does not prove when this SHA became the PR head.
  const headSeen = [
    ...exact.map((run) => run.createdAt),
    ...pr.timeline.items.flatMap((event) =>
      event.kind === "head-force-push" && event.sha === pr.headSha ? [event.at] : [],
    ),
  ]
    .filter((date) => date >= pr.openedAt)
    .sort()[0];
  const completed = exact.some(
    (run) => run.status === "completed" && run.conclusion !== null && run.conclusion !== "action_required",
  );
  const overdue =
    completed || asOfMs - Date.parse(pr.openedAt) < DAY_MS
      ? false
      : pr.headRuns.state !== "complete" || headSeen === undefined
        ? "unknown"
        : asOfMs - Date.parse(headSeen) >= DAY_MS
          ? true
          : "unknown";
  return { ...selection, overdue, headSeenAt: headSeen ?? null };
}

export function targetRecovery(evidence: TargetCiEvidence | null, ci: ReturnType<typeof ciSummary>) {
  if (ci.state !== "head" || ci.run.status !== "completed" || ci.run.conclusion !== "failure") {
    return { state: "not-applicable" } as const;
  }
  if (evidence?.failedCompletedAt == null) return { state: "unknown" } as const;
  const failedCompletedAt = evidence.failedCompletedAt;
  const success = evidence.successes.items
    .filter((run) => run.completedAt > failedCompletedAt)
    .sort((a, b) => b.completedAt.localeCompare(a.completedAt))[0];
  return success
    ? ({ state: "likely-fixed-on-target", failedCompletedAt, success } as const)
    : ({ state: evidence.successes.state === "complete" ? "no-newer-success" : "unknown" } as const);
}
