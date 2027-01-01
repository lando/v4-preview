import { withArtifactSourceSnapshot } from "@lando/container-runtime/artifact-input";
import { requireCheckpointNotRetiring, verifyCheckpointMember } from "@lando/data-mover/checkpoints";
import { annotateFailureContext, mapFailures } from "@lando/sdk/command-result";
import { AppCheckpointRestoreError } from "@lando/sdk/errors";
import {
  type AppCheckpointInfo,
  type AppCheckpointRestoreResult,
  type ServiceName,
  planDataId,
} from "@lando/sdk/schema";
import { DataMover, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { type DatabaseCapture, captureCheckpoint, prepareCheckpointCapture } from "./checkpoint-capture.ts";
import { type CheckpointTarget, desiredCheckpointPlan, withCheckpointVolumes } from "./checkpoint-context.ts";
import { assertQuietCheckpointVolumes } from "./checkpoint-observation.ts";
import { type RestorePhase, checkpointRestoreFailure, undoCommand } from "./checkpoint-restore-failure.ts";
import { withCheckpointSuspension } from "./checkpoint-runtime.ts";
import { requireApprovedRestore, selectCheckpointRestore } from "./checkpoint-selection.ts";
import { checkpointHolders, checkpointStores, sqlParticipant } from "./checkpoint-stores.ts";
import { withRecoveryEvents } from "./recovery-events.ts";

export type RestoreAppCheckpointOptions = {
  readonly reference: string;
  readonly services?: readonly string[];
  readonly noSnapshot?: boolean;
};

export const restoreCheckpoint = Effect.fn("AppCheckpoint.restoreMembers")(function* (
  checkpoint: AppCheckpointInfo,
  target: CheckpointTarget,
  input: RestoreAppCheckpointOptions,
  approved?: string,
) {
  const { plan, provider } = target;
  const storeError = (message: string, reason: string, cause?: unknown) =>
    new AppCheckpointRestoreError({
      checkpointId: checkpoint.id,
      reason,
      message,
      remediation: "Use a checkpoint whose stores and physical generations match this applied app.",
      ...(cause === undefined ? {} : { cause }),
    });
  if (checkpoint.dataName !== planDataId(plan))
    return yield* storeError("The checkpoint belongs to a different app data identity.", "data-identity");
  yield* requireCheckpointNotRetiring(checkpoint);
  const inventory = yield* checkpointStores(plan);
  const selection = yield* selectCheckpointRestore(checkpoint, inventory, input.services ?? []);
  const stores = selection.map(({ store }) => store);
  if (approved !== undefined) yield* requireApprovedRestore(approved, checkpoint.id, target, stores);
  const participant = stores.some(({ kind }) => kind !== "volume") ? yield* sqlParticipant() : undefined;
  const snapshots = new Map(
    yield* Effect.forEach(checkpoint.members, ({ handle }) =>
      verifyCheckpointMember(checkpoint, handle).pipe(Effect.map((snapshot) => [handle, snapshot] as const)),
    ),
  );
  const desiredPlan = stores.some(({ kind }) => kind === "sql")
    ? yield* desiredCheckpointPlan(target)
    : undefined;
  const mover = yield* DataMover;
  return yield* withCheckpointVolumes(target, { stores, inventory }, (locked) =>
    Effect.gen(function* () {
      if (approved === undefined) yield* requireOwningEngine(provider, "user", [plan]);
      else yield* requireApprovedRestore(approved, checkpoint.id, target, stores);
      const admitted = yield* Effect.forEach(selection, ({ member, store }) =>
        Effect.gen(function* () {
          const snapshot = snapshots.get(member.handle);
          if (snapshot === undefined)
            return yield* storeError(`Missing verified snapshot for ${store.store}.`, "member-integrity");
          if (snapshot.native !== undefined && snapshot.native.provider !== provider.id)
            return yield* storeError(
              `Snapshot for ${store.store} was saved on another provider.`,
              "provider-mismatch",
            );
          const volume = locked.volumes.find(({ ref }) => ref.store === store.physical);
          if (store.kind !== "sqlite") {
            const sourceGeneration = snapshot.sourceVolumeGeneration ?? snapshot.metadata?.volumeInstanceId;
            if (sourceGeneration === undefined || volume?.locator.identity?.generation !== sourceGeneration)
              return yield* storeError(
                `The physical volume for ${store.store} has changed.`,
                "volume-generation",
              );
          }
          const request = {
            plan,
            service: store.service,
            store: store.store,
            snapshot,
            seed: false,
            ...(store.kind === "sql" && desiredPlan !== undefined ? { desiredPlan } : {}),
          };
          if (store.kind === "volume") {
            if (snapshot.metadata !== undefined || volume === undefined)
              return yield* storeError(
                `Snapshot for ${store.store} is not a generic volume capture.`,
                "store-kind",
              );
            if (snapshot.native === undefined && provider.capabilities.volumeArchive !== true)
              return yield* storeError(
                "The provider cannot restore an archive into a volume.",
                "provider-capability",
              );
            return { kind: "volume", request, handle: member.handle, ref: volume.ref } as const;
          }
          if (participant === undefined)
            return yield* storeError(`No participant can restore ${store.store}.`, "snapshot-participant");
          return { kind: "participant", store, request, participant } as const;
        }),
      );
      const holderNames = checkpointHolders(stores);
      const volumeNames = new Set(locked.volumes.map(({ ref }) => ref.store));
      const sqlite = admitted.flatMap((entry) =>
        entry.kind === "participant" && entry.store.kind === "sqlite" ? [entry.request] : [],
      );
      const ordinaryVolumes = new Set(
        stores.flatMap((store) => (store.kind === "sqlite" ? [] : [store.store])),
      );
      let recovery: AppCheckpointInfo | undefined;
      let phase: RestorePhase = "preparing";
      const restored = new Set<string>();
      const progress = () => ({
        checkpointId: checkpoint.id,
        ...(recovery === undefined ? {} : { recoveryCheckpointId: recovery.id }),
        restored: [...restored],
      });
      const fail = (cause: unknown) =>
        checkpointRestoreFailure({ checkpointId: checkpoint.id, recovery, phase }, cause);
      const databases: DatabaseCapture[] = [];
      const admittedServers = new Map<ServiceName, ServiceRuntimeInfo>();
      const restoreWhileSuspended = withCheckpointSuspension(
        locked,
        ({ suspend, verifyQuiet, keepStopped, allowResume }) =>
          Effect.gen(function* () {
            const quiet = assertQuietCheckpointVolumes(locked, volumeNames);
            const prepared =
              input.noSnapshot === true
                ? undefined
                : yield* prepareCheckpointCapture(locked, {
                    stores,
                    databases,
                    recoveryReason: "pre-restore",
                    selection: input.services?.length ? "filtered" : "checkpoint",
                    onPublished: (saved) => {
                      recovery = saved;
                    },
                  });
            yield* suspend(holderNames, admittedServers);
            yield* quiet;
            const quietDuringRestore = verifyQuiet.pipe(
              Effect.andThen(assertQuietCheckpointVolumes(locked, ordinaryVolumes)),
            );
            // Staging is reversible. Once any store may have changed, the whole group must finish.
            const beginPublication = Effect.uninterruptible(
              keepStopped.pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    phase = "publishing";
                  }),
                ),
              ),
            );
            const recoverThenMutate = Effect.gen(function* () {
              if (prepared !== undefined) yield* captureCheckpoint(locked, prepared, quietDuringRestore);
              for (const entry of admitted) {
                yield* quietDuringRestore;
                const onCommit = () => {
                  restored.add(entry.request.store);
                };
                switch (entry.kind) {
                  case "volume":
                    yield* Effect.scoped(
                      mover.restore(entry.handle, entry.ref, {
                        beforeCommit: quietDuringRestore.pipe(Effect.andThen(beginPublication)),
                        onCommit,
                      }),
                    );
                    break;
                  case "participant":
                    yield* entry.participant.restore({
                      ...entry.request,
                      verifyQuiet: quietDuringRestore,
                      beforeCommit: beginPublication,
                      onCommit,
                    });
                    break;
                  default:
                    return entry satisfies never;
                }
              }
            });
            yield* sqlite.length > 0 && participant !== undefined
              ? participant.withRestoreLocks(sqlite, recoverThenMutate, input.noSnapshot !== true)
              : recoverThenMutate;
            yield* Effect.uninterruptible(
              allowResume.pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    phase = "resuming";
                  }),
                ),
              ),
            );
            return {
              checkpoint,
              ...(recovery === undefined ? {} : { recovery, undoCommand: undoCommand(recovery) }),
              restored: [...restored],
            } satisfies AppCheckpointRestoreResult;
          }),
      );
      const run = Effect.gen(function* () {
        yield* locked.settle.pipe(mapFailures(fail));
        // Validation can query a live server. Keep its own diagnostic, but never query torn data.
        for (const entry of admitted) {
          if (entry.kind !== "participant") continue;
          const admission = yield* entry.participant.validate(entry.request);
          switch (admission.kind) {
            case "seed":
              return yield* storeError(
                "An in-place restore requires a restore admission.",
                "snapshot-participant",
              );
            case "sql":
              admittedServers.set(entry.request.service, admission.runtime);
              break;
            case "sqlite":
              break;
            default:
              return admission satisfies never;
          }
          databases.push({ entry: entry.store, prepare: admission.prepareRecovery });
        }
        return yield* restoreWhileSuspended.pipe(mapFailures(fail));
      });
      return yield* withRecoveryEvents(
        "checkpoint-restore",
        Effect.uninterruptibleMask((interruptible) =>
          Effect.gen(function* () {
            const outcome = yield* Effect.exit(interruptible(withArtifactSourceSnapshot(run)));
            if (Exit.isSuccess(outcome)) return outcome.value;
            return yield* Effect.failCause(annotateFailureContext(outcome.cause, progress()));
          }),
        ),
        (result) => ({
          message: `Checkpoint ${checkpoint.id} was restored.`,
          context: {
            ...progress(),
            ...(result.undoCommand === undefined ? {} : { undoCommand: result.undoCommand }),
          },
        }),
      );
    }),
  );
});
