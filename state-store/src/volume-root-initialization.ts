import type {
  VolumeIdentity,
  VolumeInitializationRecord,
  VolumeRootInitializationPhase,
} from "@lando/sdk/schema";
import { type TransitionEdge, defineTransitions, planTransition } from "@lando/sdk/transitions";
import {
  type InitializationWrite,
  type StoredVolumeInitialization,
  matchesInitializationIdentity as matchesIdentity,
  refusedInitializationWrite,
  toInitializationWrite,
} from "./volume-initialization-record.ts";

/** `deferred` keeps the root initialized to readers that do not understand shared-root settling. */
type VolumeRootPhase = VolumeRootInitializationPhase | "deferred";

const rootEdges = {
  "begin-root": { from: ["pending", "in-progress", "failed"], to: "in-progress" },
  "finish-root": { from: ["in-progress"], to: "initialized", settledIn: ["initialized"] },
  "fail-root": { from: ["in-progress"], to: "failed" },
  "skip-root": {
    from: ["pending", "in-progress", "failed", "deferred"],
    to: "initialized",
    settledIn: ["initialized"],
  },
  "defer-root": { from: ["pending", "in-progress", "failed"], to: "deferred", settledIn: ["deferred"] },
} as const satisfies Record<string, TransitionEdge<VolumeRootPhase>>;

export const rootTransitions = defineTransitions<VolumeRootPhase>()(rootEdges);

type VolumeRootInitializationWrite = {
  readonly operation: "begin-root" | "finish-root" | "fail-root" | "skip-root" | "defer-root";
};

/** Earlier records without a root phase and adopted volumes never need root re-ownership. */
export const volumeNeedsRootInitialization = (
  record: VolumeInitializationRecord | null,
  identity: VolumeIdentity | undefined,
): boolean =>
  identity !== undefined &&
  identity.origin === "created" &&
  matchesIdentity(record, identity) &&
  record !== null &&
  record.root !== undefined &&
  record.root !== "initialized";

export const volumeRootSettleDeferred = (
  record: VolumeInitializationRecord | null,
  identity: VolumeIdentity,
): boolean => matchesIdentity(record, identity) && record?.sharedRoot === "undecided";

/** Root ownership changes preserve the data-seeding state of the exact created generation. */
export const planVolumeRootInitializationWrite = (
  current: StoredVolumeInitialization | null,
  identity: VolumeIdentity,
  write: VolumeRootInitializationWrite,
): InitializationWrite => {
  if (identity.origin !== "created" || !matchesIdentity(current, identity) || current === null)
    return refusedInitializationWrite;
  const { sharedRoot, ...record } = current;
  const rootPhase: VolumeRootPhase =
    sharedRoot === "undecided" ? "deferred" : (current.root ?? "initialized");
  return toInitializationWrite(
    planTransition(
      rootTransitions,
      write.operation,
      rootPhase,
      (to): StoredVolumeInitialization =>
        to === "deferred"
          ? { ...record, root: "initialized", sharedRoot: "undecided" }
          : { ...record, root: to },
    ),
  );
};
