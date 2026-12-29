import { requireCheckpointNotRetiring, verifyCheckpointMember } from "@lando/data-mover/checkpoints";
import { annotateFailureContext, causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { AppCheckpointRestoreError } from "@lando/sdk/errors";
import {
  type AppCheckpointInfo,
  type AppCheckpointRestoreResult,
  type ServiceName,
  planDataId,
} from "@lando/sdk/schema";
import { DataMover, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import { type DatabaseCapture, captureCheckpoint, prepareCheckpointCapture } from "./checkpoint-capture.ts";
import { type ResolvedCheckpointTarget, withCheckpointVolumes } from "./checkpoint-context.ts";
import { assertQuietCheckpointVolumes, withCheckpointSuspension } from "./checkpoint-runtime.ts";
import { selectCheckpointRestore } from "./checkpoint-selection.ts";
import { checkpointHolders, checkpointStores, sqlParticipant } from "./checkpoint-stores.ts";
import { withRecoveryEvents } from "./recovery-events.ts";
import { stopSelectedAppServices } from "./stop-selection.ts";

export type RestoreAppCheckpointOptions = {
  readonly reference: string;
  readonly services?: readonly string[];
  readonly noSnapshot?: boolean;
};

const undoCommand = (recovery: AppCheckpointInfo) => `lando app:checkpoint:restore ${recovery.id}`;

export const restoreCheckpoint = Effect.fn("AppCheckpoint.restoreMembers")(function* (
  checkpoint: AppCheckpointInfo,
  target: ResolvedCheckpointTarget,
  input: RestoreAppCheckpointOptions,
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
  const participant = stores.some(({ kind }) => kind !== "volume") ? yield* sqlParticipant() : undefined;
  const snapshots = new Map(
    yield* Effect.forEach(checkpoint.members, ({ handle }) =>
      verifyCheckpointMember(checkpoint, handle).pipe(Effect.map((snapshot) => [handle, snapshot] as const)),
    ),
  );
  const mover = yield* DataMover;
  return yield* withCheckpointVolumes(target, { stores, inventory }, (locked) =>
    Effect.gen(function* () {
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
          const request = { plan, service: store.service, store: store.store, snapshot };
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
      let mutationStarted = false;
      let mutationFinished = false;
      const restored = new Set<string>();
      const leftStopped = new Set<ServiceName>();
      const progress = () => ({
        checkpointId: checkpoint.id,
        ...(recovery === undefined ? {} : { recoveryCheckpointId: recovery.id }),
        restored: [...restored],
      });
      const fail = (cause: unknown) =>
        new AppCheckpointRestoreError({
          checkpointId: checkpoint.id,
          ...(recovery === undefined ? {} : { recoveryCheckpointId: recovery.id }),
          reason: mutationFinished
            ? "resume-failed"
            : mutationStarted
              ? "restore-incomplete"
              : "restore-preparation",
          message: mutationFinished
            ? `Checkpoint ${checkpoint.id} was restored, but not every service resumed and became ready.`
            : mutationStarted
              ? `Checkpoint ${checkpoint.id} was not fully restored. Suspended services were left stopped.`
              : `Checkpoint ${checkpoint.id} could not be prepared for restore.`,
          remediation: mutationFinished
            ? "Run `lando start` to resume the affected services."
            : mutationStarted
              ? recovery === undefined
                ? "Recover the affected stores before starting services. No recovery checkpoint was requested."
                : `Run \`${undoCommand(recovery)}\` before starting the affected services.`
              : (causeRemediation(cause) ?? "Fix the reported failure and retry the checkpoint restore."),
          cause,
        });
      const databases: DatabaseCapture[] = [];
      const admittedServers = new Map<ServiceName, ServiceRuntimeInfo>();
      const restore = withCheckpointSuspension(
        locked,
        ({ suspend, verifyQuiet, affected, keepStopped, allowResume }) =>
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
                  });
            yield* suspend(holderNames, admittedServers);
            yield* quiet;
            const quietDuringRestore = verifyQuiet.pipe(
              Effect.andThen(assertQuietCheckpointVolumes(locked, ordinaryVolumes)),
            );
            // Staging is reversible. Publication (or entering a participant that owns publication)
            // makes the whole group unsafe to resume until all members have completed.
            const beginPublication = Effect.uninterruptible(
              keepStopped.pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    mutationStarted = true;
                    for (const name of affected()) leftStopped.add(name);
                  }),
                ),
              ),
            );
            const recoverThenMutate = Effect.gen(function* () {
              if (prepared !== undefined)
                recovery = yield* captureCheckpoint(locked, prepared, quietDuringRestore);
              for (const entry of admitted) {
                yield* quietDuringRestore;
                const mark = () => {
                  restored.add(entry.request.store);
                };
                switch (entry.kind) {
                  case "volume":
                    yield* Effect.scoped(
                      mover.restore(entry.handle, entry.ref, {
                        beforeCommit: quietDuringRestore.pipe(Effect.andThen(beginPublication)),
                        onCommit: mark,
                      }),
                    );
                    break;
                  case "participant":
                    yield* beginPublication;
                    yield* entry.participant.restore(entry.request);
                    break;
                  default:
                    return entry satisfies never;
                }
                mark();
              }
            });
            yield* sqlite.length > 0 && participant !== undefined
              ? participant.withRestoreLocks(sqlite, recoverThenMutate, input.noSnapshot !== true)
              : recoverThenMutate;
            yield* Effect.uninterruptible(
              allowResume.pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    mutationFinished = true;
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
        (services) => stopSelectedAppServices(services, target.resolved, true).pipe(Effect.asVoid),
      );
      const run = Effect.gen(function* () {
        yield* locked.settle.pipe(mapFailures(fail));
        // Validation can query a live server. Keep its own diagnostic, but never query torn data.
        for (const entry of admitted) {
          if (entry.kind !== "participant") continue;
          const admission = yield* entry.participant.validate(entry.request);
          switch (admission.kind) {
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
        return yield* restore.pipe(mapFailures(fail));
      });
      return yield* withRecoveryEvents(
        "checkpoint-restore",
        Effect.uninterruptibleMask((interruptible) =>
          Effect.gen(function* () {
            const outcome = yield* Effect.exit(interruptible(run));
            if (Exit.isSuccess(outcome)) return outcome.value;
            const incomplete = mutationStarted && !mutationFinished;
            return yield* Effect.failCause(
              annotateFailureContext(outcome.cause, {
                ...progress(),
                ...(incomplete ? { stoppedServices: [...leftStopped] } : {}),
              }),
            );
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
