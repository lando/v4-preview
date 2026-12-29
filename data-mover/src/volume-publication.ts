import { randomUUID } from "node:crypto";
import { interruptedPublicationRefusalText } from "@lando/container-runtime/interrupted-publication";
import {
  confirmPublicationEngine,
  currentPublicationSuccessor,
  importingPublication,
  publicationSuccessor,
  snapshotRestoreEngine,
  withPublicationEngine,
} from "@lando/container-runtime/snapshot-images";
import { mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, VolumeOperationError } from "@lando/sdk/errors";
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
import {
  type VolumePublicationOperation,
  readVolumePublication,
  volumePublication,
} from "@lando/state-store/volume-publication";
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

const unverified = (error?: VolumeOperationError) => {
  const outage = error?.operation === "verifyPublicationEngine" ? error.cause : undefined;
  const { reason, remediation } = interruptedPublicationRefusalText(
    outage === undefined
      ? { kind: "refused", reason: "engine-unverified" }
      : { kind: "refused", reason: "engine-unavailable", cause: outage },
  );
  return new DataTransferError({
    message: `This volume still needs recovery because ${reason}.`,
    operation: "record-publication",
    remediation,
    ...(error === undefined ? {} : { cause: outage ?? error }),
  });
};

/** The extractor reconciles prior transactions before staging. Bind it under the lock and gate. */
export const withImportEngine = Effect.fnUntraced(function* <A, E, R>(
  stateStore: StateStoreShape,
  { provider, target, key }: Pick<Publication, "provider" | "target"> & { readonly key: string },
  body: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | DataTransferError, R> {
  const record = yield* readVolumePublication(stateStore, key).pipe(mapFailures(recordFailure));
  if (!record?.engine) return yield* body;
  if (record.providerId !== provider.id || record.coordinationKey !== key) return yield* unverified();

  const locator = yield* provider.locateVolume(target, { metadataOnly: true }).pipe(
    withPublicationEngine({ providerId: provider.id, identity: record.engine }),
    mapFailures((cause) =>
      cause._tag === "VolumeOperationError" && cause.operation === "verifyPublicationEngine"
        ? unverified(cause)
        : providerFailure("locateVolume", cause),
    ),
  );
  if (locator.coordinationKey !== key) return yield* unverified();
  return yield* body.pipe(publicationSuccessor({ key, providerId: provider.id, identity: record.engine }));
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
): Effect.fn.Return<A, E | DataTransferError | VolumeOperationError, R> {
  const successor = input.operation === "restore-native" ? undefined : yield* currentPublicationSuccessor;
  if (successor && successor.providerId !== input.provider.id) return yield* unverified();
  let settle: Effect.Effect<void> | undefined = successor ? undefined : Effect.void;
  const beforeCommit = Effect.fnUntraced(function* <CE, CR>(
    check: Effect.Effect<void, CE, CR>,
  ): Effect.fn.Return<void, CE | DataTransferError, CR> {
    // An import can create its target while staging, so only now is the generation known.
    const located = yield* input.provider
      .locateVolume(input.target)
      .pipe(mapFailures((cause) => providerFailure("locateVolume", cause)));
    yield* check;
    if (successor) {
      if (successor.key !== located.coordinationKey || (yield* importingPublication) !== successor)
        return yield* unverified();
      yield* confirmPublicationEngine.pipe(mapFailures(unverified));
    }
    const engine = input.operation === "restore-native" ? yield* snapshotRestoreEngine : successor?.identity;
    const transactionId = randomUUID();
    const startedAt = yield* DateTime.now;
    settle = yield* Effect.gen(function* () {
      const hold = yield* requireExclusiveVolumeLock(located.coordinationKey);
      const publication = yield* volumePublication(input.stateStore, located.coordinationKey);
      const begun = yield* publication.begin(hold, {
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
      if (!begun) return;
      return publication.settle(hold, transactionId).pipe(
        Effect.asVoid,
        Effect.catch((cause) =>
          Effect.logWarning("Could not clear the volume publication record; recovery will.", cause),
        ),
      );
    }).pipe(mapFailures(recordFailure));
    if (!settle) return yield* unverified();
    yield* input.onCommitting ?? Effect.void;
  });
  let committed = false;
  const onCommit = () => {
    if (committed || !settle) return;
    committed = true;
    input.onCommit?.();
  };
  const action = publish(beforeCommit, onCommit);
  const result = successor
    ? yield* action.pipe(
        withPublicationEngine(successor),
        mapFailures((cause) =>
          cause instanceof VolumeOperationError && cause.operation === "verifyPublicationEngine"
            ? unverified(cause)
            : cause,
        ),
      )
    : yield* action;
  if (!settle) return yield* unverified();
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
