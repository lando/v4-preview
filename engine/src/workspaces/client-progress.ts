import type { WorkspaceInfo } from "@lando/sdk/schema";
import type { ClientRequest, ClientWorkspace } from "./client-state.ts";

export const admissionEvidence = (
  requests: readonly ClientRequest[],
  info: WorkspaceInfo,
  next: ClientRequest | undefined,
) => {
  const bases = new Set<number>();
  for (const row of requests) {
    if (row.admitted && row.intent.workspaceId === info.workspaceId) bases.add(row.intent.generation);
  }
  if (next?.admitted) bases.add(next.intent.generation);
  let floor = info.generation ?? 0;
  for (const base of bases) floor = Math.max(floor, base + 1);
  return { bases, floor };
};

const inFlightState = {
  create: "creating",
  start: "starting",
  stop: "stopping",
  remove: "removing",
} as const;

export const followsAdmittedObservation = (
  current: WorkspaceInfo,
  incoming: WorkspaceInfo | undefined,
  progress: {
    readonly original: ClientRequest | undefined;
    readonly sameAttempt: boolean;
    readonly kind: "checkpoint" | "terminal" | "other";
  },
) => {
  const { original, sameAttempt, kind } = progress;
  if (
    !original ||
    !incoming ||
    incoming.generation !== current.generation ||
    incoming.generation !== original.intent.generation + 1 ||
    (original.delivery !== "unknown" && original.delivery !== "unfinished")
  )
    return false;

  const inFlight = current.state === inFlightState[original.intent.method];
  switch (kind) {
    case "checkpoint":
      return inFlight && incoming.state === "partial" && !original.fenced && sameAttempt;
    case "terminal":
      return (
        (inFlight || current.state === "partial") &&
        (incoming.state === "running" || incoming.state === "stopped")
      );
    case "other":
      return false;
  }
};

// The target can return paths, live routes and diagnostics to the caller. The ledger
// keeps only the durable observation; its pending rows come from our own requests.
export const observeWorkspace = (
  workspace: ClientWorkspace,
  info: WorkspaceInfo,
  interveningHead?: string,
): ClientWorkspace => {
  const { directory, routes, pending, reason, headCommit, ...fields } = info;
  const revision = workspace.revision + 1;
  const head = interveningHead ?? headCommit ?? workspace.info.headCommit;
  return {
    ...workspace,
    revision,
    ...(interveningHead === undefined && headCommit !== undefined && { headRevision: revision }),
    info: {
      ...fields,
      ...(head !== undefined && { headCommit: head }),
      ...(reason && /^[a-z][a-z0-9-]*$/u.test(reason) && { reason }),
      fresh: false,
    },
  };
};
