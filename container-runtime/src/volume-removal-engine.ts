import { mapFailureCause, mapFailures } from "@lando/sdk/command-result";
import {
  ProviderInternalError,
  ProviderUnavailableError,
  type StateStoreError,
  VolumeOperationError,
} from "@lando/sdk/errors";
import type { FailureRole, VolumeIdentity } from "@lando/sdk/schema";
import { type ProviderError, StateStore, VolumeReceipts } from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Context, Effect, Exit, Option } from "effect";
import { redactorFor } from "./redact.ts";
import {
  confirmPublicationEngine,
  onPublicationEngine,
  publicationOutageAdvice,
  snapshotRecoveryAdvice,
  withPublicationEngine,
} from "./snapshot-engine.ts";
import type { TeardownVolumeRuntime } from "./teardown-volumes.ts";
import { type RemovalProof, isUnboundNativePublication, volumeCleanupAdvice } from "./volume-settlement.ts";

export { settleVolumeRecords } from "./volume-settlement.ts";

type RemovalTarget = Pick<VolumeIdentity, "coordinationKey" | "nativeName"> &
  Partial<Pick<VolumeIdentity, "generation" | "ownerRoot">>;
type ReceiptCheck = RemovalProof & { settlement?: Exit.Exit<boolean, StateStoreError> };
const cleanupPending = "volume-cleanup-pending";

export const isVolumeCleanupPending = (error: ProviderError) =>
  error instanceof VolumeOperationError &&
  typeof error.details === "object" &&
  error.details !== null &&
  "reason" in error.details &&
  error.details.reason === cleanupPending;

// A receipt may cross the provider port, but its proof belongs to just one locked
// observation. Never borrow a previous locate's client to confirm a subsequent delete.
export const VolumeRemovalProof = Context.Reference<ReceiptCheck | undefined>(
  "@lando/container-runtime/VolumeRemovalProof",
  { defaultValue: () => undefined },
);

export const volumeRemovalEngine = Effect.fnUntraced(function* (providerId: string, volume: RemovalTarget) {
  const { coordinationKey: key, nativeName } = volume;
  const state = yield* Effect.serviceOption(StateStore);
  const refusal = (cause?: unknown) => {
    if (cause instanceof VolumeOperationError && cause.operation === "removeVolume") return cause;
    const outage =
      cause instanceof VolumeOperationError && cause.operation === "verifyPublicationEngine"
        ? cause.cause
        : cause instanceof ProviderUnavailableError || cause instanceof ProviderInternalError
          ? cause
          : undefined;
    return new VolumeOperationError({
      providerId,
      operation: "removeVolume",
      store: nativeName,
      message: `Lando could not verify removal of volume ${nativeName} on the engine that recorded its restore.`,
      remediation:
        outage === undefined
          ? storeErrorRemediation(cause, snapshotRecoveryAdvice)
          : publicationOutageAdvice(outage),
      cause: outage ?? cause,
    });
  };
  if (Option.isNone(state)) return yield* refusal();
  const read = readVolumePublication(state.value, key).pipe(mapFailures(refusal));
  const record = yield* read;
  if (isUnboundNativePublication(record)) return yield* refusal();
  if (
    record?.engine &&
    (record.providerId !== providerId ||
      record.nativeName !== nativeName ||
      record.coordinationKey !== key ||
      (volume.ownerRoot && record.ownerRoot && record.ownerRoot !== volume.ownerRoot) ||
      (volume.generation && record.generation && record.generation !== volume.generation))
  )
    return yield* refusal();
  if (record?.engine) {
    const hold = yield* requireExclusiveVolumeLock(key, "volume-publication.retire").pipe(
      mapFailures(refusal),
    );
    if (hold.nativeName !== nativeName) return yield* refusal();
  }
  let proof: ReceiptCheck | undefined;
  const observe = Effect.fnUntraced(function* <A, R>(action: Effect.Effect<A, ProviderError, R>) {
    if (!record?.engine) return yield* action;
    proof = undefined;
    const result = yield* action.pipe(
      withPublicationEngine({ providerId, identity: record.engine }),
      mapFailures((error) =>
        error._tag === "VolumeOperationError" && error.operation === "verifyPublicationEngine"
          ? refusal(error)
          : error,
      ),
    );
    proof = { key, providerId, transactionId: record.transactionId, identity: record.engine };
    return result;
  });
  const settle = Effect.fnUntraced(function* (
    outcome: "removed" | "absent",
    receipts: Effect.Effect<void>,
    removed?: readonly string[],
  ) {
    if (!record?.engine) return yield* receipts;
    if (!proof) return yield* refusal();
    const verified = proof;
    proof = undefined;
    yield* receipts.pipe(Effect.provideService(VolumeRemovalProof, verified));
    const pending = (cause?: StateStoreError, role?: FailureRole) =>
      new VolumeOperationError({
        providerId,
        operation: "removeVolume",
        store: nativeName,
        message: `Volume ${nativeName} was ${outcome === "removed" ? "removed" : "already absent"}, but Lando could not finish cleaning up its local recovery records.`,
        details: { reason: cleanupPending, outcome, ...(removed && { removed: [...removed] }) },
        remediation:
          role !== undefined && cause
            ? cause.remediation
            : `${volumeCleanupAdvice(cause)} Keep the recovery records. Lando retries cleanup before reusing this volume.`,
        cause,
      });
    const { settlement } = verified;
    if (settlement) {
      if (Exit.isFailure(settlement))
        return yield* Effect.failCause(mapFailureCause(settlement.cause, pending));
      if (!settlement.value) return yield* pending();
    }
    // A best-effort port need not report a result. Only a cleared journal releases ownership.
    if (yield* readVolumePublication(state.value, key).pipe(mapFailures(pending))) return yield* pending();
  });
  const bound = record?.engine ? record : undefined;
  return { observe, settle, refusal: bound ? refusal : undefined, bound };
});

type TeardownCall<A> = (runtime: TeardownVolumeRuntime) => Effect.Effect<A, ProviderError>;

// Teardown bypasses the data plane. Bind both requests and checks to its actual client.
export const teardownRemovalEngine = Effect.fnUntraced(function* (
  runtime: TeardownVolumeRuntime,
  volume: RemovalTarget,
) {
  const { providerId } = runtime.ctx;
  const { observe, settle, refusal, bound } = yield* volumeRemovalEngine(providerId, volume);
  if (!refusal) return { runtime, settle, refusal, run: <A>(call: TeardownCall<A>) => call(runtime) };
  const { api } = runtime;
  if (!api?.request || Option.isNone(yield* Effect.serviceOption(VolumeReceipts))) return yield* refusal();
  const send = api.request;
  const onEngine = onPublicationEngine({
    ...runtime,
    api,
    providerId,
    store: volume.nativeName,
    redactor: redactorFor(runtime.ctx),
  });
  const request: TeardownVolumeRuntime["request"] = (input) =>
    input.method === "DELETE"
      ? confirmPublicationEngine.pipe(Effect.andThen(() => send(input)))
      : send(input);
  // A delete and all its stale-holder cleanup share one sticky probe. Inventory
  // absence has just one request, which must also be verified after it returns.
  const run = <A>(call: TeardownCall<A>) =>
    Effect.suspend(() => call({ ...runtime, request })).pipe(onEngine, observe);
  const inspect: TeardownVolumeRuntime["request"] = (input) => run((live) => live.request(input));
  return { runtime: { ...runtime, request: inspect }, run, settle, refusal, bound };
});
