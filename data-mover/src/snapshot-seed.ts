import { mapFailures } from "@lando/sdk/command-result";
import { SnapshotOwnershipError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  type AppCheckpointInfo,
  type SnapshotHandle,
  SnapshotInfo,
  VolumeIdentity,
  type VolumeInfo,
  type VolumeRef,
  snapshotHandle,
} from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import { type VolumeLockRequest, requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import { Context, Effect, Schema } from "effect";
import { checkpointEntry, sameCheckpoint, sameSnapshotHandle } from "./checkpoint-store.ts";
import { type SnapshotPersistence, findSnapshotInfo } from "./snapshot-catalog.ts";
import { stateFailure } from "./snapshot-paths.ts";
import { sharedVolumeInitialization } from "./volume-initialization.ts";

type CheckpointSeedGrant = {
  readonly checkpoint: AppCheckpointInfo;
  readonly member: SnapshotInfo;
  readonly targetRoot: AbsolutePath;
  /** The seed coordinator allocates a separate operation id for each target store. */
  readonly operationId: string;
};

export const CheckpointSeed = Context.Reference<CheckpointSeedGrant | undefined>(
  "@lando/data-mover/CheckpointSeed",
  { defaultValue: () => undefined },
);

/** Only the internal seed coordinator supplies this binding, after participant validation. */
export const withCheckpointSeed = <A, E, R>(
  grant: CheckpointSeedGrant,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => Effect.provideService(body, CheckpointSeed, grant);

const sameSnapshotInfo = Schema.toEquivalence(SnapshotInfo);
const sameVolumeIdentity = Schema.toEquivalence(VolumeIdentity);

export const requireCheckpointSeedTarget = Effect.fnUntraced(function* (
  persistence: SnapshotPersistence,
  source: {
    readonly grant: CheckpointSeedGrant;
    readonly handle: SnapshotHandle;
    readonly info: SnapshotInfo;
  },
  target: {
    readonly volume: VolumeInfo | undefined;
    readonly identity: VolumeIdentity | undefined;
    readonly lock: VolumeLockRequest | undefined;
    readonly store: VolumeRef;
  },
) {
  const { checkpoint, member, targetRoot, operationId } = source.grant;
  const identity = target.volume?.identity;
  const reject = () =>
    new SnapshotOwnershipError({
      message:
        "Checkpoint seed requires a committed member and the matching fresh target initialization claim.",
      snapshotId: source.handle.id,
      sourceVolumeInstanceId: member.sourceVolumeGeneration ?? member.metadata?.volumeInstanceId ?? "unknown",
      ...(identity === undefined ? {} : { targetVolumeInstanceId: identity.generation }),
      remediation: "Retry worktree creation with a committed checkpoint and a freshly created target store.",
    });
  if (
    !sameSnapshotHandle(source.handle, snapshotHandle(member)) ||
    !matchesSeedMember(source.info, member, checkpoint) ||
    (member.sourceVolumeGeneration ?? member.metadata?.volumeInstanceId) === undefined ||
    targetRoot === checkpoint.owner.appRoot ||
    identity === undefined ||
    target.identity === undefined ||
    !sameVolumeIdentity(identity, target.identity) ||
    identity.origin !== "created" ||
    identity.ownerRoot !== targetRoot ||
    identity.nativeName !== target.store.store ||
    target.lock === undefined ||
    identity.nativeName !== target.lock.name ||
    identity.coordinationKey !== target.lock.key
  )
    return yield* Effect.fail(reject());
  const hold = yield* requireExclusiveVolumeLock(target.lock.key).pipe(mapFailures(reject));
  if (hold.nativeName !== identity.nativeName) return yield* Effect.fail(reject());
  const committed = yield* (yield* checkpointEntry(persistence, checkpoint)).read;
  if (
    committed === null ||
    !sameCheckpoint(checkpoint, committed) ||
    !committed.members.some(({ handle }) => sameSnapshotHandle(source.handle, handle))
  )
    return yield* Effect.fail(reject());

  // Check the live sidecar against the member that passed preflight. Other checkpoints
  // may pin the same member, but cannot change its payload, address or owner.
  const current = yield* findSnapshotInfo(persistence, source.handle);
  if (!matchesSeedMember(current, member, checkpoint)) return yield* Effect.fail(reject());

  const initialization = yield* sharedVolumeInitialization(persistence.stateStore, identity).pipe(
    Effect.flatMap((state) => state.read),
    mapFailures((cause) => stateFailure("volume-initialization-read", cause)),
  );
  if (initialization?.state._tag !== "in-progress" || initialization.state.operationId !== operationId)
    return yield* Effect.fail(reject());
  return identity.generation;
});

const matchesSeedMember = (info: SnapshotInfo, member: SnapshotInfo, checkpoint: AppCheckpointInfo) =>
  info.owner.appRoot === checkpoint.owner.appRoot &&
  info.owner.ownerKey === checkpoint.owner.ownerKey &&
  info.checkpointRefs?.includes(checkpoint.id) === true &&
  (info.native === undefined ||
    (info.native.digest === info.digest && info.native.sizeBytes === info.sizeBytes)) &&
  sameSnapshotInfo(info, { ...member, checkpointRefs: info.checkpointRefs });

export const requireSnapshotSeedTarget = Effect.fn("DataMover.requireSnapshotSeedTarget")(function* (
  stateStore: StateStoreShape,
  info: SnapshotInfo,
  target: { readonly volume: VolumeInfo | undefined; readonly store: VolumeRef },
) {
  const identity = target.volume?.identity;
  const reject = () =>
    new SnapshotOwnershipError({
      message: "Physical snapshot seed target ownership or initialization claim is unverified.",
      snapshotId: info.id,
      sourceVolumeInstanceId: info.metadata?.volumeInstanceId ?? "unknown",
      ...(identity === undefined ? {} : { targetVolumeInstanceId: identity.generation }),
      remediation:
        "Seed only into a freshly created volume of the same app and service; move data between apps with db:export and db:seed <file>.",
    });
  if (identity === undefined) return yield* Effect.fail(reject());
  if (
    info.metadata === undefined ||
    info.store.app !== target.store.app ||
    info.store.store !== target.store.store ||
    identity.ownerRoot !== info.owner.appRoot ||
    identity.nativeName !== target.store.store
  ) {
    return yield* Effect.fail(reject());
  }
  const initialization = yield* sharedVolumeInitialization(stateStore, identity).pipe(
    Effect.flatMap((state) => state.read),
    mapFailures((cause) => stateFailure("volume-initialization-read", cause)),
  );
  if (initialization?.state._tag !== "in-progress") return yield* Effect.fail(reject());
});
