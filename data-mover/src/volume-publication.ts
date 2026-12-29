import { randomUUID } from "node:crypto";
import { interruptedPublicationRefusalText } from "@lando/container-runtime/interrupted-publication";
import { snapshotRestoreEngine } from "@lando/container-runtime/snapshot-images";
import { mapFailures } from "@lando/sdk/command-result";
import { DataTransferError } from "@lando/sdk/errors";
import type { VolumeRef, VolumeRestoreSpec } from "@lando/sdk/schema";
import { ProviderId } from "@lando/sdk/schema";
import type {
  ProviderError,
  RuntimeProviderShape,
  StateStoreShape,
  VolumeImportSpec,
} from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import { type VolumePublicationOperation, volumePublication } from "@lando/state-store/volume-publication";
import { DateTime, Effect, type Scope } from "effect";
import { providerFailure } from "./provider-failure.ts";

interface Publication {
  readonly stateStore: StateStoreShape;
  readonly provider: RuntimeProviderShape;
  readonly target: VolumeRef;
  readonly operation: VolumePublicationOperation;
  readonly snapshotId?: string;
  /** Runs between the record's `begin` and the provider's first change to live data. */
  readonly onCommitting?: Effect.Effect<void> | undefined;
  readonly onCommit?: (() => void) | undefined;
}

const recordFailure = (cause: unknown) =>
  new DataTransferError({
    message: "Lando couldn't record that it is replacing the volume's contents, so the data is unchanged.",
    operation: "record-publication",
    remediation: storeErrorRemediation(
      cause,
      "Check permissions and free space in Lando's data directory, then retry.",
    ),
    cause,
  });

/**
 * Run one provider publication between its host record's `begin` and `settle`. The record is
 * written last before the provider changes live data. It is cleared only when the provider
 * reports the whole replacement complete; every other exit leaves it for recovery. `onCommit` runs
 * once and before that, so a caller cut off in between never takes the missing record for unchanged data.
 */
const recorded = Effect.fnUntraced(function* <A, E, R>(
  input: Publication,
  publish: (
    beforeCommit: <CE, CR>(
      check: Effect.Effect<void, CE, CR>,
    ) => Effect.Effect<void, CE | DataTransferError, CR>,
    onCommit: () => void,
  ) => Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E, R> {
  let settle: Effect.Effect<void> = Effect.void;
  const beforeCommit = Effect.fnUntraced(function* <CE, CR>(
    check: Effect.Effect<void, CE, CR>,
  ): Effect.fn.Return<void, CE | DataTransferError, CR> {
    // An import can create its target while staging, so only now is the generation known.
    const located = yield* input.provider
      .locateVolume(input.target)
      .pipe(mapFailures((cause) => providerFailure("locateVolume", cause)));
    yield* check;
    const engine = input.operation === "restore-native" ? yield* snapshotRestoreEngine : undefined;
    const transactionId = randomUUID();
    const startedAt = yield* DateTime.now;
    const begun = yield* Effect.gen(function* () {
      const hold = yield* requireExclusiveVolumeLock(located.coordinationKey);
      const publication = yield* volumePublication(input.stateStore, located.coordinationKey);
      settle = publication.settle(hold, transactionId).pipe(
        Effect.asVoid,
        Effect.catch((cause) =>
          Effect.logWarning("Could not clear the volume publication record; recovery will.", cause),
        ),
      );
      return yield* publication.begin(hold, {
        nativeName: located.nativeName,
        ...(located.identity === undefined
          ? {}
          : { generation: located.identity.generation, ownerRoot: located.identity.ownerRoot }),
        providerId: ProviderId.make(input.provider.id),
        ...(engine === undefined ? {} : { engine }),
        transactionId,
        operation: input.operation,
        ...(input.snapshotId === undefined ? {} : { snapshotId: input.snapshotId }),
        startedAt,
      });
    }).pipe(mapFailures(recordFailure));
    if (!begun) {
      const { remediation } = interruptedPublicationRefusalText({
        kind: "refused",
        reason: "engine-unverified",
      });
      return yield* new DataTransferError({
        message: "Lando could not verify the engine of an unfinished restore on this volume.",
        operation: "record-publication",
        remediation,
      });
    }
    yield* input.onCommitting ?? Effect.void;
  });
  let committed = false;
  const onCommit = () => {
    if (committed) return;
    committed = true;
    input.onCommit?.();
  };
  const result = yield* publish(beforeCommit, onCommit);
  onCommit();
  yield* settle;
  return result;
});

/** The only DataMover path to `provider.importVolume`. */
export const publishImport = <E, R>(
  input: Omit<Publication, "target">,
  spec: VolumeImportSpec<E, R>,
): Effect.Effect<void, ProviderError | DataTransferError | E, Scope.Scope | R> =>
  recorded({ ...input, target: spec.target }, (beforeCommit, onCommit) =>
    input.provider.importVolume<E | DataTransferError, R>({
      ...spec,
      beforeCommit: beforeCommit(spec.beforeCommit),
      onCommit,
    }),
  );

/** The only DataMover path to `provider.restoreVolume`. */
export const publishNativeSnapshot = <E>(
  input: Omit<Publication, "target" | "operation">,
  spec: VolumeRestoreSpec,
  check: Effect.Effect<void, E>,
): Effect.Effect<void, ProviderError | DataTransferError | E, Scope.Scope> =>
  recorded({ ...input, target: spec.target, operation: "restore-native" }, (beforeCommit, onCommit) =>
    input.provider.restoreVolume(spec, { beforeCommit: beforeCommit(check), onCommit }),
  );
