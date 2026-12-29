import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { ProviderCapabilityError } from "@lando/sdk/errors";
import { type AppPlanBase, PortablePath, type VolumeRef } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import type { RuntimeProviderShape, StateStoreShape } from "@lando/sdk/services";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import {
  type VolumePublicationOperation,
  readVolumePublication,
  volumePublication,
} from "@lando/state-store/volume-publication";
import { Effect, Result } from "effect";
import { boundedDiagnostic } from "./completion-diagnostic.ts";
import { prepareSnapshotHelper } from "./data-version-records.ts";
import { volumeHoldersAdvice } from "./ephemeral-data-helpers.ts";
import { dataHelperImage } from "./helper-images.ts";
import { type QuietVolumeHolder, blockingVolumeHolders } from "./quiet-volume.ts";
import {
  CurrentPublicationEngine,
  type PublicationEngineCheck,
  snapshotRecoveryAdvice,
} from "./snapshot-engine.ts";
import {
  VOLUME_ARCHIVE_MOUNT,
  type VolumeArchiveReconcileVerdict,
  parseVolumeArchiveReconcileVerdict,
  volumeArchiveReconcileCommand,
} from "./volume-archive.ts";

/** Why an interrupted publication could not be finished. The record stays in every case. */
export type InterruptedPublicationRefusal = { readonly kind: "refused" } & (
  | { readonly reason: "held"; readonly holders: ReadonlyArray<QuietVolumeHolder> }
  | { readonly reason: "helper-unavailable"; readonly cause: unknown }
  | {
      readonly reason: "helper-failed";
      readonly exitCode?: number;
      readonly stderrTail?: string;
      readonly cause?: unknown;
    }
  | {
      readonly reason: "observation-failed";
      readonly step: "record" | "volume" | "holders" | "container";
      readonly cause?: unknown;
    }
  | { readonly reason: "volume-moved" }
  | { readonly reason: "engine-unverified" }
  | { readonly reason: "lock-not-held" }
);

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

/**
 * Why an interrupted publication is still unfinished, as a clause, and what to do about it. Without
 * `continueWith` the caller changed nothing, and retrying is enough.
 */
export const interruptedPublicationRefusalText = (
  refusal: InterruptedPublicationRefusal,
  continueWith?: string,
): { readonly reason: string; readonly remediation: string } => {
  const next = continueWith ?? "retry";
  const causeAdvice = (cause: unknown) => {
    const advice = causeRemediation(cause);
    return advice === undefined || continueWith === undefined ? advice : `${advice} Then ${next}.`;
  };
  switch (refusal.reason) {
    case "engine-unverified":
      return {
        reason: "Lando could not verify the engine that began the restore",
        remediation: `${snapshotRecoveryAdvice} Then ${continueWith ?? "run `lando start` to finish it"}.`,
      };
    case "held":
      return volumeHoldersAdvice(refusal.holders, next);
    case "helper-unavailable":
      return {
        reason: "Lando's storage helper image is not available",
        remediation:
          (refusal.cause instanceof ProviderCapabilityError ? causeAdvice(refusal.cause) : undefined) ??
          `Check network access to the container registry, then ${next}.`,
      };
    case "helper-failed":
      return {
        reason: `Lando's storage helper failed${refusal.stderrTail === undefined ? "" : `: ${refusal.stderrTail.trim()}`}`,
        remediation: `Check that the container runtime has free disk space, then ${next}.`,
      };
    case "observation-failed":
      return refusal.step === "record"
        ? {
            reason: "Lando could not read what it saved about it",
            remediation:
              causeAdvice(refusal.cause) ?? `Restore access to your Lando data directory, then ${next}.`,
          }
        : {
            reason: "the container runtime could not report the state of the volume and its containers",
            remediation: `Run \`lando doctor\` to check the container runtime, then ${next}.`,
          };
    case "volume-moved":
    case "lock-not-held":
      return {
        reason: "the volume changed while Lando was checking it",
        remediation: `Wait for any other Lando command on this app to finish, then ${next}.`,
      };
    default:
      return refusal satisfies never;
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
 */
export const finishInterruptedPublication = Effect.fn("Volume.finishInterruptedPublication")(function* (
  input: FinishInterruptedPublicationInput,
): Effect.fn.Return<InterruptedPublicationResult> {
  const { stateStore, provider, plan, ownPlans = [], ref, coordinationKey, force = false } = input;
  const read = yield* Effect.result(readVolumePublication(stateStore, coordinationKey));
  if (Result.isFailure(read))
    return refuse({ reason: "observation-failed", step: "record", cause: read.failure });
  const record = read.success;
  if (record === null && !force) return { kind: "none" };

  const held = yield* Effect.result(requireExclusiveVolumeLock(coordinationKey));
  if (Result.isFailure(held)) return refuse({ reason: "lock-not-held" });
  const engine = record?.engine;
  const unverified = refuse({ reason: "engine-unverified" });
  if (record?.engine && record.providerId !== provider.id) return unverified;
  // A provider wrapper can change clients between calls. Require fresh proof
  // from the client that actually made each observation, even for absence.
  const guarded = Effect.fnUntraced(function* <A, E>(action: Effect.Effect<A, E>) {
    if (!engine) return yield* Effect.result(action);
    const check: PublicationEngineCheck = { identity: engine };
    const result = yield* Effect.result(action.pipe(Effect.provideService(CurrentPublicationEngine, check)));
    if (!check.confirm || !(yield* Effect.isSuccess(check.confirm))) return undefined;
    return result;
  });
  // A record that cannot be cleared costs one more helper run later; the volume itself is settled.
  const clear = (operation: "reconcile" | "retire") =>
    volumePublication(stateStore, coordinationKey).pipe(
      Effect.flatMap((publication) => publication[operation](held.success, engine && { engine })),
      Effect.catch((cause) => Effect.logWarning("Could not clear the volume publication record.", cause)),
    );

  const observed = yield* guarded(provider.locateVolume(ref));
  if (!observed) return unverified;
  if (Result.isFailure(observed))
    return refuse({ reason: "observation-failed", step: "volume", cause: observed.failure });
  const locator = observed.success;
  if (locator.coordinationKey !== coordinationKey) return refuse({ reason: "volume-moved" });
  if (locator.presence === "absent") {
    yield* clear("retire");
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
  const prepared = yield* Effect.result(prepareSnapshotHelper(provider));
  if (Result.isFailure(prepared)) return refuse({ reason: "helper-unavailable", cause: prepared.failure });
  const blocking = yield* guarded(
    Effect.gen(function* () {
      const holders = yield* provider
        .volumeHolders(ref, { reclaimStaleHelpers: true })
        .pipe(mapFailures((cause) => refuse({ reason: "observation-failed", step: "holders", cause })));
      return yield* blockingVolumeHolders({
        provider,
        plans: [plan, ...ownPlans],
        store: ref.store,
        holders,
        purpose: "replace",
      }).pipe(mapFailures((cause) => refuse({ reason: "observation-failed", step: "container", cause })));
    }),
  );
  if (!blocking) return unverified;
  if (Result.isFailure(blocking)) return blocking.failure;
  if (blocking.success.length > 0) return refuse({ reason: "held", holders: blocking.success });

  const ran = yield* guarded(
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
  );
  if (!ran) return unverified;
  if (Result.isFailure(ran)) return refuse({ reason: "helper-failed", cause: ran.failure });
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
