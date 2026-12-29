import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import type { EngineIdentity, VolumeIdentity } from "@lando/sdk/schema";
import { type ProviderError, StateStore, VolumeReceipts } from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Context, Effect, Option } from "effect";
import { redactorFor } from "./redact.ts";
import {
  confirmPublicationEngine,
  onPublicationEngine,
  publicationOutageAdvice,
  snapshotRecoveryAdvice,
  withPublicationEngine,
} from "./snapshot-engine.ts";
import type { TeardownVolumeRuntime } from "./teardown-volumes.ts";

type RemovalTarget = Pick<VolumeIdentity, "coordinationKey" | "nativeName"> &
  Partial<Pick<VolumeIdentity, "generation" | "ownerRoot">>;
type RemovalProof = {
  readonly key: string;
  readonly transactionId: string;
  readonly identity: EngineIdentity;
};

// A receipt may cross the provider port, but its proof belongs to just one locked
// observation. Never borrow a previous locate's client to confirm a subsequent delete.
export const VolumeRemovalProof = Context.Reference<RemovalProof | undefined>(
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
  if (
    record?.engine &&
    (record.providerId !== providerId ||
      record.nativeName !== nativeName ||
      record.coordinationKey !== key ||
      (volume.ownerRoot && record.ownerRoot && record.ownerRoot !== volume.ownerRoot) ||
      (volume.generation && record.generation && record.generation !== volume.generation))
  )
    return yield* refusal();
  if (record?.engine)
    yield* requireExclusiveVolumeLock(key, "volume-publication.retire").pipe(mapFailures(refusal));
  let proof: RemovalProof | undefined;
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
    proof = { key, transactionId: record.transactionId, identity: record.engine };
    return result;
  });
  const settle = Effect.fnUntraced(function* (receipts: Effect.Effect<void>) {
    if (!record?.engine) return yield* receipts;
    if (!proof) return yield* refusal();
    const verified = proof;
    proof = undefined;
    yield* receipts.pipe(Effect.provideService(VolumeRemovalProof, verified));
    // The SDK receipt port is best effort. A refused retirement must not authorize
    // reuse of this name or disposal of the provider's last ownership record.
    if (yield* read) return yield* refusal();
  });
  return { observe, settle, refusal: record?.engine ? refusal : undefined };
});

type TeardownCall<A> = (runtime: TeardownVolumeRuntime) => Effect.Effect<A, ProviderError>;

// Teardown bypasses the data plane. Bind both requests and checks to its actual client.
export const teardownRemovalEngine = Effect.fnUntraced(function* (
  runtime: TeardownVolumeRuntime,
  volume: RemovalTarget,
) {
  const { providerId } = runtime.ctx;
  const { observe, settle, refusal } = yield* volumeRemovalEngine(providerId, volume);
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
  return { runtime: { ...runtime, request: inspect }, run, settle, refusal };
});
