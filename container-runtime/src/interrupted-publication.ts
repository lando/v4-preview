import type { StateStoreError } from "@lando/sdk/errors";
import { type AppPlanBase, PortablePath, type VolumeRef, planAppIdentity } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import type { ProviderError, RuntimeProviderShape, StateStoreShape } from "@lando/sdk/services";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import {
  type VolumePublicationOperation,
  readVolumePublication,
  volumePublication,
} from "@lando/state-store/volume-publication";
import { Effect, Result } from "effect";
import { boundedDiagnostic } from "./completion-diagnostic.ts";
import { prepareSnapshotHelper } from "./data-version-records.ts";
import { dataHelperImage } from "./helper-images.ts";
import { withHelperMountVolumes } from "./helper-volumes.ts";
import type { InterruptedPublicationRefusal } from "./publication-refusal.ts";
import { guardExistingVolume, guardPublicationVolume } from "./publication-volume.ts";
import { blockingVolumeHolders } from "./quiet-volume.ts";
import { withPublicationEngine } from "./snapshot-engine.ts";
import {
  VOLUME_ARCHIVE_MOUNT,
  type VolumeArchiveReconcileVerdict,
  parseVolumeArchiveReconcileVerdict,
  volumeArchiveReconcileCommand,
} from "./volume-archive.ts";
import { GLOBAL_CACHE_OWNER, isGlobalCacheStore } from "./volume-ownership.ts";
import { isUnboundNativePublication, settleVolumeRecords } from "./volume-settlement.ts";

export {
  type InterruptedPublicationRefusal,
  interruptedPublicationRefusalText,
  publicationCleanupFailure,
} from "./publication-refusal.ts";

/** Names what was cut short; every operation that replaces a volume when nothing recorded which. */
export const publicationAction = (operation: VolumePublicationOperation | undefined): string => {
  switch (operation) {
    case undefined:
      return "restore, import, or upgrade";
    case "import":
    case "upgrade":
      return operation;
    case "restore-archive":
    case "restore-native":
      return "restore";
    default:
      return operation satisfies never;
  }
};

export type InterruptedPublicationResult =
  | { readonly kind: "none" }
  | { readonly kind: "retired"; readonly because: "volume-absent" | "generation-changed" }
  | {
      readonly kind: "reconciled";
      readonly outcome: VolumeArchiveReconcileVerdict;
      /** Absent when only the volume showed the interruption. */
      readonly operation?: VolumePublicationOperation;
    }
  | InterruptedPublicationRefusal;

export interface FinishInterruptedPublicationInput {
  readonly stateStore: StateStoreShape;
  readonly provider: Pick<
    RuntimeProviderShape,
    "id" | "capabilities" | "locateVolume" | "volumeHolders" | "inspect" | "pullArtifact" | "run"
  >;
  /** Declares `ref.store`. */
  readonly plan: AppPlanBase;
  /** Other plans of the same app, whose containers count as its own services too. */
  readonly ownPlans?: ReadonlyArray<AppPlanBase> | undefined;
  readonly ref: VolumeRef;
  /** The key of the physical volume the caller holds exclusively. */
  readonly coordinationKey: string;
  /** The caller saw an unfinished publication on the volume, so a missing record proves nothing. */
  readonly force?: boolean;
}

const refuse = <const R extends Omit<InterruptedPublicationRefusal, "kind">>(refusal: R) =>
  ({ kind: "refused", ...refusal }) as const;

/**
 * Finish or discard a volume publication that was cut short, before anything opens the volume.
 * Call it under the volume's exclusive physical lock. Without a record it does no engine work.
 * After verified absence, propagate settlement failures intact for the caller's recovery diagnostic.
 */
export const finishInterruptedPublication = Effect.fn("Volume.finishInterruptedPublication")(function* (
  input: FinishInterruptedPublicationInput,
): Effect.fn.Return<InterruptedPublicationResult, StateStoreError> {
  const { stateStore, provider, plan, ownPlans = [], ref, coordinationKey, force = false } = input;
  const read = yield* Effect.result(readVolumePublication(stateStore, coordinationKey));
  if (Result.isFailure(read))
    return refuse({ reason: "observation-failed", step: "record", cause: read.failure });
  const record = read.success;
  if (record === null && !force) return { kind: "none" };

  const held = yield* Effect.result(requireExclusiveVolumeLock(coordinationKey));
  if (Result.isFailure(held)) return refuse({ reason: "lock-not-held" });
  const engine = record?.engine;
  if (isUnboundNativePublication(record)) return refuse({ reason: "engine-unverified" });
  if (record?.engine && record.providerId !== provider.id) return refuse({ reason: "engine-unverified" });
  const guarded = withPublicationEngine(engine && { providerId: provider.id, identity: engine });
  const failed = (
    cause: ProviderError,
    step: "volume" | "holders" | "container" | "helper-unavailable" | "helper-failed",
  ) => {
    if (engine && cause._tag === "VolumeOperationError" && cause.operation === "verifyPublicationEngine")
      return cause.cause === undefined
        ? refuse({ reason: "engine-unverified", cause })
        : refuse({ reason: "engine-unavailable", cause: cause.cause });
    if (cause._tag === "VolumeOperationError" && cause.operation === "locateVolume")
      return refuse({ reason: "observation-failed", step: "volume", cause });
    if (step === "helper-unavailable" || step === "helper-failed") return refuse({ reason: step, cause });
    return refuse({ reason: "observation-failed", step, cause });
  };
  // A reconciled volume or a replacement generation has no pending deletion to settle.
  const clear = (operation: "reconcile" | "retire") =>
    volumePublication(stateStore, coordinationKey).pipe(
      Effect.flatMap((publication) => publication[operation](held.success, engine && { engine })),
      Effect.catch((cause) => Effect.logWarning("Could not clear the volume publication record.", cause)),
    );

  const observed = yield* Effect.result(guarded(provider.locateVolume(ref)));
  if (Result.isFailure(observed)) return failed(observed.failure, "volume");
  const locator = observed.success;
  if (locator.coordinationKey !== coordinationKey) return refuse({ reason: "volume-moved" });
  if (locator.presence === "absent") {
    if (record?.engine) {
      const store = plan.stores.find(
        ({ name, scope }) => name === ref.store && (ref.scope === undefined || scope === ref.scope),
      );
      if (!store) return refuse({ reason: "volume-moved" });
      const ownerRoot = isGlobalCacheStore(store) ? GLOBAL_CACHE_OWNER : planAppIdentity(plan).appRoot;
      const settled = yield* settleVolumeRecords(
        stateStore,
        { ...locator, ownerRoot },
        {
          key: coordinationKey,
          providerId: provider.id,
          transactionId: record.transactionId,
          identity: record.engine,
        },
      );
      if (!settled) return refuse({ reason: "volume-cleanup-pending" });
    } else yield* clear("retire");
    return { kind: "retired", because: "volume-absent" };
  }
  if (locator.presence !== "present") return refuse({ reason: "observation-failed", step: "volume" });
  // An unreadable generation is not a different one. Reconciling touches only Lando's own entries.
  const generation = locator.identity?.generation;
  if (
    !force &&
    record?.generation !== undefined &&
    generation !== undefined &&
    record.generation !== generation
  ) {
    yield* clear("retire");
    return { kind: "retired", because: "generation-changed" };
  }

  // Acquire the image first: a pull can be slow, and nothing slow may follow the holder check.
  const prepared = yield* Effect.result(guarded(prepareSnapshotHelper(provider)));
  if (Result.isFailure(prepared)) return failed(prepared.failure, "helper-unavailable");
  const holders = yield* Effect.result(guarded(provider.volumeHolders(ref, { reclaimStaleHelpers: true })));
  if (Result.isFailure(holders)) return failed(holders.failure, "holders");
  const blocking = yield* Effect.result(
    blockingVolumeHolders({
      provider: { inspect: (target) => guarded(provider.inspect(target)) },
      plans: [plan, ...ownPlans],
      store: ref.store,
      holders: holders.success,
      purpose: "replace",
    }),
  );
  if (Result.isFailure(blocking)) return failed(blocking.failure, "container");
  if (blocking.success.length > 0) return refuse({ reason: "held", holders: blocking.success });

  // Do not let helper preparation or mount creation recreate a volume that vanished after observation.
  const runGuarded = engine
    ? withPublicationEngine({
        providerId: provider.id,
        identity: engine,
        volumes: [
          guardPublicationVolume(provider.id, { ref, key: coordinationKey, name: locator.nativeName }),
        ],
      })
    : withHelperMountVolumes([
        guardExistingVolume(provider.id, { store: ref.store, name: locator.nativeName }),
      ]);
  const ran = yield* Effect.result(
    runGuarded(
      Effect.scoped(
        provider.run({
          owner: { app: plan.id, plan },
          image: dataHelperImage.ref,
          command: volumeArchiveReconcileCommand(),
          mounts: [
            {
              type: "volume",
              store: ref.store,
              target: PortablePath.make(VOLUME_ARCHIVE_MOUNT),
              readOnly: false,
            },
          ],
          captureStdout: true,
          remove: true,
        }),
      ),
    ),
  );
  if (Result.isFailure(ran)) return failed(ran.failure, "helper-failed");
  const { exitCode, stdout, stderr } = ran.success;
  const outcome = exitCode === 0 ? parseVolumeArchiveReconcileVerdict(stdout) : undefined;
  if (outcome === undefined) {
    const redactor = createRedactor("secrets", { values: [] });
    const stderrTail = boundedDiagnostic(stderr, (value) => redactor.redactValue(value));
    return refuse({
      reason: "helper-failed",
      exitCode,
      ...(stderrTail === undefined ? {} : { stderrTail }),
    });
  }
  yield* clear("reconcile");
  return {
    kind: "reconciled",
    outcome,
    ...(record === null ? {} : { operation: record.operation }),
  };
});
