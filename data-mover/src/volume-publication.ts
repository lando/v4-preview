import { randomUUID } from "node:crypto";
import {
  type InterruptedPublicationRefusal,
  interruptedPublicationRefusalText,
} from "@lando/container-runtime/interrupted-publication";
import {
  currentPublicationSuccessor,
  guardPublicationVolume,
  importingPublication,
  publicationSuccessor,
  snapshotRestoreEngine,
  withPublicationEngine,
} from "@lando/container-runtime/snapshot-images";
import { mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, VolumeOperationError } from "@lando/sdk/errors";
import {
  type EngineIdentity,
  ProviderId,
  type VolumeLocator,
  type VolumeRef,
  type VolumeRestoreSpec,
} from "@lando/sdk/schema";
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

const engineRefusal = (
  refusal: Extract<InterruptedPublicationRefusal, { reason: "engine-unavailable" | "engine-unverified" }>,
) => {
  const { reason, remediation } = interruptedPublicationRefusalText(refusal);
  return new DataTransferError({
    message: `This volume still needs recovery because ${reason}.`,
    operation: "record-publication",
    remediation,
    ...(refusal.cause === undefined ? {} : { cause: refusal.cause }),
  });
};

const unavailable = (cause: unknown) =>
  engineRefusal({ kind: "refused", reason: "engine-unavailable", cause });
const unverified = (error?: VolumeOperationError) =>
  error?.operation === "verifyPublicationEngine" && error.cause !== undefined
    ? unavailable(error.cause)
    : engineRefusal({ kind: "refused", reason: "engine-unverified", ...(error && { cause: error }) });

const observationFailure = (cause: ProviderError) =>
  cause._tag === "VolumeOperationError" &&
  (cause.operation === "verifyPublicationEngine" || cause.operation === "restoreVolume")
    ? unverified(cause)
    : providerFailure("locateVolume", cause);

export interface TransferVolume {
  readonly ref: VolumeRef;
  readonly role: "source" | "target";
  readonly key: string;
  readonly name: string;
  readonly presence: VolumeLocator["presence"];
}

/** All helpers can reconcile leftovers. Bind one engine, but only supersede the target's record. */
export const withTransferEngine = Effect.fnUntraced(function* <A, E, R>(
  stateStore: StateStoreShape,
  provider: RuntimeProviderShape,
  requests: readonly TransferVolume[],
  body: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | DataTransferError, R> {
  const bound = [];
  let identity: EngineIdentity | undefined;
  let targetKey: string | undefined;
  for (const request of requests) {
    const { key, name, role } = request;
    const record = yield* readVolumePublication(stateStore, key).pipe(mapFailures(recordFailure));
    if (!record?.engine) continue;
    if (
      record.providerId !== provider.id ||
      record.coordinationKey !== key ||
      record.nativeName !== name ||
      (identity && identity.fingerprint !== record.engine.fingerprint)
    )
      return yield* unverified();
    identity = record.engine;
    if (role === "target") targetKey = key;
    bound.push(request);
  }
  if (!identity) return yield* body;

  const binding = { providerId: provider.id, identity };
  // A stopped runtime can supply a lock address without establishing presence. Its normal
  // operation startup runs too late for this first live probe.
  if (provider.ensureReady && bound.some(({ presence }) => presence === undefined))
    yield* provider.ensureReady.pipe(mapFailures(unavailable));
  const volumes = [];
  for (const request of bound) {
    const locator = yield* provider
      .locateVolume(request.ref, { metadataOnly: true })
      .pipe(withPublicationEngine(binding), mapFailures(observationFailure));
    const volume = guardPublicationVolume(provider.id, request);
    yield* volume.requirePresent(locator).pipe(mapFailures(observationFailure));
    volumes.push(volume);
  }
  return yield* body.pipe(
    publicationSuccessor({ ...binding, volumes, ...(targetKey === undefined ? {} : { key: targetKey }) }),
  );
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
  const successor = yield* currentPublicationSuccessor;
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
      const publisher = yield* importingPublication;
      if (publisher?.binding !== successor || !publisher.confirmTarget) return yield* unverified();
      yield* publisher.confirmTarget(located).pipe(mapFailures(observationFailure));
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
