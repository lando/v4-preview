import {
  hasCheckpointsToPurge,
  listCheckpoints,
  preflightSnapshotRemovals,
  purgeCheckpointManifests,
  readCheckpointsToPurge,
} from "@lando/data-mover/checkpoints";
import { hasSnapshotLeftovers, removeSnapshotLeftovers } from "@lando/data-mover/snapshot-captures";
import {
  ExpectedSnapshotSidecar,
  type SnapshotSidecar,
  countSnapshotSidecars,
} from "@lando/data-mover/snapshot-catalog";
import { PreparedSnapshotOwner } from "@lando/data-mover/snapshot-removal";
import {
  type AbsolutePath,
  type AppPlanBase,
  type SnapshotInfo,
  appIdentityKey,
  planAppIdentity,
  snapshotHandle,
} from "@lando/sdk/schema";
import {
  DataMover,
  type DataMoverError,
  EventService,
  PathsService,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import type { TaskTreeController } from "@lando/sdk/task-progress";
import { Cause, Effect } from "effect";
import { prepareTeardownOwners } from "../providers/runtime-observation.ts";
import { preDestroyEvent, publishDestroyCompletion } from "./destroy-events.ts";
import type { TeardownPlan } from "./destroy-plan.ts";
import { withDestroyProgress } from "./destroy-progress.ts";
import { prepareRecoveryOwners, prepareRootRecovery } from "./missing-root-recovery.ts";

export const ownedSnapshots = Effect.fn("AppOperation.ownedSnapshots")(function* (
  roots: ReadonlyArray<AbsolutePath>,
) {
  const mover = yield* DataMover;
  const owned = new Map<string, SnapshotInfo>();
  for (const root of roots) {
    for (const info of yield* mover.listSnapshots({ ownerKey: appIdentityKey("owner", root) })) {
      owned.set(`${info.owner.ownerKey}\0${info.id}`, info);
    }
  }
  return [...owned.values()];
});

const pinReads = new Set(["checkpoint-id", "checkpoint-open", "checkpoint-read"]);
const checkpointReads = new Set([...pinReads, "validate-path", "checkpoint-gc-journal"]);
const catalogReads = new Set([...checkpointReads, "list", "open", "read-sidecar"]);
const failedReads = (cause: Cause.Cause<DataMoverError>, operations: ReadonlySet<string>) =>
  cause.reasons.length > 0 &&
  cause.reasons.every(
    (reason) =>
      Cause.isFailReason(reason) &&
      reason.error._tag === "DataTransferError" &&
      reason.error.operation !== undefined &&
      operations.has(reason.error.operation),
  );

const unknownCount = <E extends DataMoverError>(cause: Cause.Cause<E>) =>
  failedReads(cause, catalogReads) ? Effect.succeed("unknown" as const) : Effect.failCause(cause);

export const previewSnapshotCatalogs = Effect.fn("AppOperation.previewSnapshotCatalogs")(function* (
  roots: readonly AbsolutePath[],
  purge: boolean,
) {
  const owners = roots.map((root) => planAppIdentity({ root }));
  const countSnapshots = ownedSnapshots(roots).pipe(Effect.map((infos) => infos.length));
  if (purge) {
    const records = yield* Effect.forEach(owners, readCheckpointsToPurge);
    return {
      checkpoints: records.flatMap(({ manifests }) => manifests).length,
      snapshots: yield* countSnapshots,
    };
  }
  const checkpoints = yield* Effect.forEach(owners, listCheckpoints).pipe(
    Effect.map((lists) => lists.flat().length),
    Effect.catchCause(unknownCount),
  );
  // Pins can disagree with readable manifests. Only suspect the checkpoint path if its own scan failed.
  const pinFailures = checkpoints === "unknown" ? checkpointReads : pinReads;
  const snapshots = yield* countSnapshots.pipe(
    Effect.catchCause((cause) =>
      failedReads(cause, pinFailures) ? countSnapshotSidecars(owners) : Effect.failCause(cause),
    ),
    Effect.catchCause(unknownCount),
  );
  return { checkpoints, snapshots };
});

const snapshotRemoval = (
  info: SnapshotInfo,
  preparedOwners?: ReadonlySet<string>,
  expected?: SnapshotSidecar | null,
) => ({
  ...(expected !== undefined ? { expected } : {}),
  handle: snapshotHandle(info),
  preparedOwner: info.native && preparedOwners?.has(info.native.provider) ? info.native.provider : undefined,
});

export type SnapshotPurge = {
  readonly snapshots: ReadonlyArray<ReturnType<typeof snapshotRemoval>>;
  /** Roots whose checkpoint manifests or uncataloged snapshot archives a purge deletes too. */
  readonly leftoverRoots: ReadonlyArray<AbsolutePath>;
};

export const removeSnapshots = Effect.fn("AppOperation.removeSnapshots")(function* (
  targets: SnapshotPurge["snapshots"],
) {
  const mover = yield* DataMover;
  let removed = 0;
  for (const { handle, preparedOwner, expected } of targets) {
    const outcome = yield* mover.removeSnapshot(handle).pipe(
      Effect.provideService(PreparedSnapshotOwner, preparedOwner),
      Effect.provideService(ExpectedSnapshotSidecar, expected),
      Effect.as("removed" as const),
      // Another destroy or prune removed it after listing; it is gone, but not by this purge.
      Effect.catchTag("SnapshotNotFoundError", () => Effect.succeed("absent" as const)),
    );
    if (outcome === "removed") removed += 1;
  }
  return removed;
});

/** The roots that own checkpoints or uncataloged archives, which no other evidence reveals. */
export const snapshotLeftoverRoots = Effect.fn("AppOperation.snapshotLeftoverRoots")(function* (
  roots: ReadonlyArray<AbsolutePath>,
) {
  const paths = yield* PathsService;
  return yield* Effect.filter(roots, (root) =>
    Effect.gen(function* () {
      if (yield* hasCheckpointsToPurge(planAppIdentity({ root }))) return true;
      return yield* hasSnapshotLeftovers({ paths }, appIdentityKey("owner", root));
    }),
  );
});

/** Share readiness across the two reads, never the evidence for a recording engine or its payloads. */
export const makeSnapshotPurgeSelection = (request: {
  readonly roots: readonly AbsolutePath[];
  readonly preparedOwners: ReadonlySet<string>;
}) => {
  const preparedOwners = new Set(request.preparedOwners);
  const prepare = Effect.fnUntraced(function* (provider: RuntimeProviderShape) {
    if (preparedOwners.has(provider.id)) return;
    yield* prepareTeardownOwners([provider]);
    preparedOwners.add(provider.id);
  });
  return Effect.gen(function* () {
    const infos = yield* ownedSnapshots(request.roots);
    const leftoverRoots = yield* snapshotLeftoverRoots(request.roots);
    const verified = yield* preflightSnapshotRemovals({
      snapshots: infos,
      checkpointRoots: leftoverRoots,
      prepare,
    });
    const snapshots = infos.map((info) =>
      snapshotRemoval(
        info,
        preparedOwners,
        info.native ? (verified(snapshotHandle(info)) ?? null) : undefined,
      ),
    );
    return { infos, snapshots, leftoverRoots };
  });
};

const purgeCheckpoints = Effect.fn("AppOperation.purgeCheckpoints")(function* (
  roots: ReadonlyArray<AbsolutePath>,
) {
  const removed = yield* Effect.forEach(roots, (root) => purgeCheckpointManifests(planAppIdentity({ root })));
  return removed.includes(true);
});

/** Delete the uncataloged archives of these roots and report whether this purge deleted any. */
const purgeSnapshotLeftovers = Effect.fn("AppOperation.purgeSnapshotLeftovers")(function* (
  roots: ReadonlyArray<AbsolutePath>,
) {
  const paths = yield* PathsService;
  const stateStore = yield* StateStore;
  let removed = false;
  for (const root of roots) {
    const deleted = yield* removeSnapshotLeftovers({ paths, stateStore }, appIdentityKey("owner", root));
    removed ||= deleted;
  }
  return removed;
});

export const removeTeardownSnapshots = Effect.fnUntraced(function* (
  plan: Pick<TeardownPlan, "snapshots" | "leftoverRoots" | "recovery">,
  tree: TaskTreeController,
) {
  yield* tree.startTask("snapshots");
  const result = yield* Effect.gen(function* () {
    if (plan.recovery !== undefined)
      return { snapshotsRemoved: yield* plan.recovery.remove, leftoversRemoved: true };
    const checkpointsRemoved = yield* purgeCheckpoints(plan.leftoverRoots);
    const snapshotsRemoved = yield* removeSnapshots(plan.snapshots);
    const leftoversRemoved = (yield* purgeSnapshotLeftovers(plan.leftoverRoots)) || checkpointsRemoved;
    return { snapshotsRemoved, leftoversRemoved };
  }).pipe(Effect.tapError(() => tree.failTask("snapshots")));
  yield* tree.completeTask("snapshots");
  return result;
});

/** A backup token grants no authority over workers, applied state, volume claims or app caches. */
export const removeRecoveryOnly = Effect.fnUntraced(function* (root: AbsolutePath, approval: string) {
  const blocker = yield* prepareRecoveryOwners(root, approval);
  if (blocker) return blocker;
  const recovery = yield* prepareRootRecovery(root, approval);
  const events = yield* EventService;
  const { refs } = recovery;
  const id = refs[0]?.id ?? root;
  for (const app of refs) yield* events.publish(preDestroyEvent(app, "snapshots"));
  yield* withDestroyProgress({
    events,
    plan: { id, name: id },
    children: { snapshots: true, provider: false, fileSync: false, proxy: false, hostProxy: false },
    outcome: () => "destroyed",
    work: (tree) => removeTeardownSnapshots({ recovery, snapshots: [], leftoverRoots: [] }, tree),
  });
  yield* publishDestroyCompletion(
    { refs, evidence: "snapshots", authored: undefined },
    { outcome: "destroyed" },
  );
  return { outcome: "destroyed" as const, reason: "Removed the confirmed checkpoints and snapshots only." };
});

export const scratchOwnedSnapshots = Effect.fn("AppOperation.scratchOwnedSnapshots")(function* (
  plan: AppPlanBase,
) {
  const mover = yield* DataMover;
  const snapshots = yield* mover.listSnapshots({ ownerKey: planAppIdentity(plan).ownerKey });
  return snapshots.filter((info) => info.store.app === plan.id).map((info) => snapshotRemoval(info));
});
