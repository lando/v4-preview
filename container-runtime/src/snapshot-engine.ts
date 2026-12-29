import { redactProviderError } from "@lando/redaction/provider-error";
import { mapFailures } from "@lando/sdk/command-result";
import { VolumeOperationError } from "@lando/sdk/errors";
import type { EngineIdentity, VolumeSnapshotRef } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { Context, Effect, Result } from "effect";
import type { ProviderDataPlaneOptions } from "./data-plane.ts";
import { podmanEngineIdentity } from "./engine-identity.ts";

export type SnapshotOperation = "inspectVolumeSnapshot" | "removeVolumeSnapshot" | "restoreVolume";
export type SnapshotWrite = "snapshotVolume" | "snapshotVolume.rollback";
type EngineOperation = SnapshotOperation | SnapshotWrite | "listVolumeSnapshots" | "verifyPublicationEngine";
export type SnapshotEngine = Pick<ProviderDataPlaneOptions, "api" | "providerId" | "endpointNamespace"> & {
  readonly store?: string;
  readonly expectedEngine?: EngineIdentity;
};
export type BoundSnapshotEngine = SnapshotEngine & { readonly identity: EngineIdentity };

// One DataMover operation, from its initial volume listing to provider capture or
// restore. Never retain this binding on the provider, which can outlive the engine.
interface SnapshotObservation {
  readonly source: "capture" | VolumeSnapshotRef;
  identity?: EngineIdentity;
}

export const CurrentSnapshotObservation = Context.Reference<SnapshotObservation | undefined>(
  "@lando/container-runtime/CurrentSnapshotObservation",
  { defaultValue: () => undefined },
);

export const snapshotObservation = (source: SnapshotObservation["source"] | undefined) =>
  Effect.provideService(CurrentSnapshotObservation, source === undefined ? undefined : { source });

// Restore inspection also binds legacy images that had no engine on their sidecar.
export const snapshotRestoreEngine = Effect.map(CurrentSnapshotObservation, (observation) =>
  observation && observation.source !== "capture"
    ? (observation.source.engine ?? observation.identity)
    : undefined,
);

/** One recovery call. The actual data-plane client must supply its own live check. */
interface PublicationEngineCheck {
  readonly identity: EngineIdentity;
  confirm?: Effect.Effect<void, ProviderError>;
  failure?: ProviderError;
}

const CurrentPublicationEngine = Context.Reference<PublicationEngineCheck | undefined>(
  "@lando/container-runtime/CurrentPublicationEngine",
  { defaultValue: () => undefined },
);

export const confirmPublicationEngine = Effect.flatMap(
  CurrentPublicationEngine,
  (check) => check?.confirm ?? Effect.void,
);

export const snapshotEngineRemediation =
  "Lando can't distinguish a host rename from a different engine. Reconnect the original Podman engine with its original hostname and storage path (graphRoot).";
export const snapshotRecoveryAdvice = `Do not repeat the restore. ${snapshotEngineRemediation}`;

export const verificationFailure = (
  { providerId, store }: SnapshotEngine,
  operation: EngineOperation,
  reason?: string | number,
) =>
  new VolumeOperationError({
    providerId,
    operation,
    ...(store === undefined ? {} : { store }),
    message:
      typeof reason === "number"
        ? `The container engine refused the native snapshot operation (HTTP ${reason}).`
        : (reason ?? "The native snapshot or its recording engine could not be verified."),
    remediation:
      operation === "listVolumeSnapshots" || operation === "snapshotVolume"
        ? "Check provider runtime health with lando doctor and retry."
        : "Reconnect the original engine and check the saved snapshot image before retrying.",
    ...(typeof reason === "number" ? { details: { status: reason, body: "[redacted]" } } : {}),
  });

export const bindSnapshotEngine = Effect.fnUntraced(function* (
  engine: SnapshotEngine,
  operation: EngineOperation,
  recorded?: EngineIdentity,
): Effect.fn.Return<BoundSnapshotEngine, ProviderError> {
  const identity =
    engine.api.info && podmanEngineIdentity(yield* engine.api.info, engine.endpointNamespace ?? "");
  if (!identity)
    return yield* Effect.fail(
      verificationFailure(engine, operation, "The snapshot engine could not be identified."),
    );
  const mismatch = (message: string) =>
    Effect.fail(
      new VolumeOperationError({
        providerId: engine.providerId,
        operation,
        store: engine.store,
        message,
        remediation: snapshotEngineRemediation,
      }),
    );
  if (recorded && identity.fingerprint !== recorded.fingerprint)
    return yield* mismatch("The snapshot engine changed.");
  if (engine.expectedEngine && identity.fingerprint !== engine.expectedEngine.fingerprint)
    return yield* mismatch("This is not the approved snapshot engine.");
  return { ...engine, identity };
});

export const confirmSnapshotEngine = (engine: BoundSnapshotEngine, operation: EngineOperation) =>
  bindSnapshotEngine(engine, operation, engine.identity).pipe(Effect.asVoid);

/** Bind one provider call, including its finalizers. A wrapper may select a new client on every call. */
export const withPublicationEngine = (providerId: string, identity: EngineIdentity | undefined) =>
  Effect.fnUntraced(function* <A, R>(action: Effect.Effect<A, ProviderError, R>) {
    if (!identity) return yield* action;
    const check: PublicationEngineCheck = { identity };
    const result = yield* Effect.result(action.pipe(Effect.provideService(CurrentPublicationEngine, check)));
    // A verified action can itself fail with ProviderUnavailableError (e.g. a registry refusal).
    // Only a failure to reach or confirm the client is evidence about the engine.
    const verificationError = (cause: ProviderError) =>
      cause._tag === "VolumeOperationError" && cause.operation === "verifyPublicationEngine"
        ? cause
        : new VolumeOperationError({
            providerId,
            operation: "verifyPublicationEngine",
            message: "The container runtime could not report the restore engine's identity.",
            remediation: cause.remediation,
            cause,
          });
    if (check.confirm) {
      yield* check.confirm.pipe(mapFailures(verificationError));
      return yield* Effect.fromResult(result);
    }
    if (Result.isSuccess(result))
      return yield* new VolumeOperationError({
        providerId,
        operation: "verifyPublicationEngine",
        message: "The provider did not verify the engine that began the restore.",
        remediation: snapshotRecoveryAdvice,
      });
    if (result.failure._tag === "ProviderUnavailableError" || result.failure._tag === "ProviderInternalError")
      return yield* verificationError(result.failure);
    return yield* Effect.fail(result.failure);
  });

/** Only the client doing the work can supply the live proof, never a cached provider identity. */
export const onPublicationEngine = (client: SnapshotEngine & Pick<ProviderDataPlaneOptions, "redactor">) =>
  Effect.fnUntraced(function* <A, R>(action: Effect.Effect<A, ProviderError, R>) {
    const check = yield* CurrentPublicationEngine;
    if (!check) return yield* action;
    const probe = confirmSnapshotEngine(
      { ...client, identity: check.identity },
      "verifyPublicationEngine",
    ).pipe(
      mapFailures((cause) => redactProviderError(cause, client.redactor)),
      // Best-effort stale-helper cleanup may absorb the failure. Never lose that broken proof.
      Effect.tapError((cause) =>
        Effect.sync(() => {
          check.failure ??= cause;
        }),
      ),
    );
    const confirm = Effect.suspend(() => (check.failure ? Effect.fail(check.failure) : probe));
    check.confirm = confirm;
    yield* confirm;
    return yield* action;
  });
