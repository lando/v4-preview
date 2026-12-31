import { mapFailures } from "@lando/sdk/command-result";
import { DataTransferError } from "@lando/sdk/errors";
import { type AppIdentity, type SnapshotHandle, snapshotHandle } from "@lando/sdk/schema";
import { PathsService, StateStore } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { checkpointPersistence, readCheckpointsToPurge } from "./checkpoint-inventory.ts";
import { nativeRecoveryReference } from "./recovery-native.ts";
import { readRecoveryOwner } from "./recovery-owner.ts";
import { SnapshotSidecar, openSnapshot } from "./snapshot-catalog.ts";
import { withCheckpointCapture, withSnapshotLocks } from "./snapshot-lock.ts";
import { requireSafeSegment, stateFailure } from "./snapshot-paths.ts";

const sameSidecar = Schema.toEquivalence(SnapshotSidecar);

const refuse = (message: string) =>
  new DataTransferError({
    operation: "forget-snapshot",
    message,
    remediation:
      "Review the exact snapshot ID, store and checkpoint protections in this app before retrying.",
  });

const changed = () => refuse("The snapshot or its recovery catalog changed. No record was forgotten.");

/** The caller takes the app mutation lock for each phase, releasing it while asking for consent. */
export const prepareSnapshotForget = Effect.fn("DataMover.prepareSnapshotForget")(function* (
  owner: AppIdentity,
  store: string,
  id: string,
) {
  yield* requireSafeSegment(store);
  yield* requireSafeSegment(id);
  const access = yield* checkpointPersistence;
  const read = readRecoveryOwner(access, owner.ownerKey);
  const before = yield* read;
  const info = before?.snapshots.find((entry) => entry.store.store === store && entry.id === id);
  if (
    !before ||
    !info ||
    before.root !== owner.appRoot ||
    (owner.dataRoot !== undefined && owner.dataRoot !== before.dataRoot) ||
    info.store.scope === "global" ||
    nativeRecoveryReference(info)?.provider !== "lando"
  )
    return yield* refuse("No matching managed native snapshot record was verified for this app and store.");

  const handle = snapshotHandle(info);
  // App and scope can change without changing the physical address held by an older manifest.
  const targetsRecord = (member: SnapshotHandle) =>
    member.ownerKey === owner.ownerKey && member.store.store === store && member.id === id;
  const check = Effect.gen(function* () {
    const { manifests, retirements, journal } = yield* readCheckpointsToPurge(owner).pipe(
      Effect.provideService(PathsService, access.paths),
      Effect.provideService(StateStore, access.stateStore),
    );
    if (
      info.nativeRemovalProof !== undefined ||
      (info.checkpointRefs?.length ?? 0) > 0 ||
      journal.holds(handle) ||
      [...manifests, ...retirements].some(({ members }) =>
        members.some((member) => targetsRecord(member.handle)),
      )
    )
      return yield* refuse("A checkpoint, pending removal or interrupted cleanup protects this snapshot.");
  });
  const locked = (remove: boolean) =>
    withSnapshotLocks(access.stateStore, [handle], (locks) =>
      Effect.gen(function* () {
        if (!locks.holds(handle) || (yield* read)?.approval !== before.approval) return yield* changed();
        yield* check;
        if (!remove) return;
        const bucket = yield* openSnapshot(access, handle);
        yield* bucket
          .mutate((current) =>
            current !== null && sameSidecar(current, info)
              ? Effect.succeed({ _tag: "Remove", result: undefined } as const)
              : Effect.fail(changed()),
          )
          .pipe(
            mapFailures((cause) =>
              cause instanceof DataTransferError ? cause : stateFailure("forget-snapshot", cause),
            ),
          );
      }),
    ).pipe(withCheckpointCapture(owner), Effect.provideService(StateStore, access.stateStore));
  yield* locked(false);
  return {
    info: { id, store, app: info.store.app, ownerKey: owner.ownerKey, digest: info.digest },
    forget: locked(true),
  };
});
