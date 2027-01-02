import { redactProviderError } from "@lando/redaction/provider-error";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import type { EngineIdentity, VolumeLocator, VolumeSnapshotRef } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { Cause, Context, Effect, Stream } from "effect";
import type { ProviderDataPlaneOptions } from "./data-plane.ts";
import { makePodmanStorageIdentity } from "./podman/storage-identity.ts";
import type { PublicationVolume } from "./publication-volume.ts";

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
type SnapshotObservation =
  | { readonly source: "capture"; identity?: EngineIdentity }
  | { readonly source: VolumeSnapshotRef };

export const CurrentSnapshotObservation = Context.Reference<SnapshotObservation | undefined>(
  "@lando/container-runtime/CurrentSnapshotObservation",
  { defaultValue: () => undefined },
);

export const snapshotObservation = (source: SnapshotObservation["source"] | undefined) => {
  const observation = source === "capture" ? ({ source } as const) : source && { source };
  return Effect.provideService(CurrentSnapshotObservation, observation);
};

export const snapshotRestoreEngine = Effect.map(CurrentSnapshotObservation, (observation) =>
  observation && observation.source !== "capture" ? observation.source.engine : undefined,
);

interface PublicationBinding {
  readonly providerId: string;
  readonly identity: EngineIdentity;
  readonly key?: string;
  readonly volumes?: readonly PublicationVolume[];
}

type PublicationProof = Effect.Effect<void, VolumeOperationError>;
interface Verification {
  confirm?: PublicationProof;
  failure?: Cause.Cause<VolumeOperationError>;
}

type PublicationEngineCheck = { readonly binding: PublicationBinding } & (
  | { readonly kind: "transaction" }
  | ({ readonly kind: "call" } & Verification)
  | {
      readonly kind: "observe" | "import";
      readonly confirm: PublicationProof;
      readonly confirmTarget: ((locator: VolumeLocator) => Effect.Effect<void, ProviderError>) | undefined;
    }
);

const CurrentPublicationEngine = Context.Reference<PublicationEngineCheck | undefined>(
  "@lando/container-runtime/CurrentPublicationEngine",
  { defaultValue: () => undefined },
);

export const confirmPublicationEngine = Effect.flatMap(CurrentPublicationEngine, (check) =>
  check && check.kind !== "transaction" ? (check.confirm ?? Effect.void) : Effect.void,
);

/** Only a bound destination has a successor key. Source-only helpers still need the engine. */
export const publicationSuccessor = (binding: PublicationBinding) =>
  Effect.provideService(CurrentPublicationEngine, { kind: "transaction", binding });

export const currentPublicationSuccessor = Effect.map(CurrentPublicationEngine, (check) =>
  check?.binding.key === undefined ? undefined : check.binding,
);

export const publicationVolumes = Effect.map(CurrentPublicationEngine, (check) => check?.binding.volumes);

export const importingPublication = Effect.map(CurrentPublicationEngine, (check) =>
  check?.kind === "import" ? check : undefined,
);

export const snapshotEngineRemediation =
  "Reconnect the Podman engine that still has the original storage marker. A hostname, socket path, or matching image alone cannot prove it is the original store.";
export const snapshotRecoveryAdvice = `Do not repeat the restore. ${snapshotEngineRemediation}`;

export const publicationOutageAdvice = (cause: unknown) => {
  // A runtime repair may suggest a retry that is unsafe once publication has begun.
  const repair =
    causeRemediation(cause)?.replace(
      /(?:, then (?:retry(?: the command)?|try again)| and try again)\./gu,
      ".",
    ) ?? "Run `lando doctor` to check the container runtime.";
  return `Do not repeat the restore. ${repair} Check that Lando is connected to the original engine.`;
};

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
  const mismatch = (message: string) =>
    new VolumeOperationError({
      providerId: engine.providerId,
      operation,
      store: engine.store,
      message,
      remediation: snapshotEngineRemediation,
    });
  // A native helper's check replaces the generic check and must satisfy the publication binding.
  const publication =
    operation === "snapshotVolume" || operation === "restoreVolume"
      ? (yield* CurrentPublicationEngine)?.binding
      : undefined;
  if (publication && engine.providerId !== publication.providerId)
    return yield* mismatch("This is not the provider that began the restore.");
  const marker = makePodmanStorageIdentity(engine.api, engine.endpointNamespace ?? "", {
    providerId: engine.providerId,
  });
  const identity = yield* marker
    .read()
    .pipe(
      mapFailures((error) =>
        error._tag === "ProviderUnavailableError" && error.operation === "storage-identity"
          ? mismatch(error.message)
          : error,
      ),
    );
  if (!identity) return yield* mismatch("The Podman storage marker is missing.");
  if (recorded && identity.fingerprint !== recorded.fingerprint)
    return yield* mismatch(
      "The Podman storage that recorded the snapshot or publication could not be verified.",
    );
  if (publication && identity.fingerprint !== publication.identity.fingerprint)
    return yield* mismatch("This is not the Podman storage where the restore began.");
  if (engine.expectedEngine && identity.fingerprint !== engine.expectedEngine.fingerprint)
    return yield* mismatch("This is not the approved snapshot engine.");
  return { ...engine, identity };
});

export const confirmSnapshotEngine = (engine: BoundSnapshotEngine, operation: EngineOperation) =>
  bindSnapshotEngine(engine, operation, engine.identity).pipe(Effect.asVoid);

const verificationError = (providerId: string, cause: ProviderError) =>
  new VolumeOperationError({
    providerId,
    operation: "verifyPublicationEngine",
    message: "The container runtime could not report the restore engine's identity.",
    remediation: `${publicationOutageAdvice(cause)} Then run \`lando start\` to finish it.`,
    cause,
  });

/** Bind one provider call, including its finalizers. A wrapper may select a new client on every call. */
export const withPublicationEngine = (binding: PublicationBinding | undefined) =>
  Effect.fnUntraced(function* <A, E, R>(action: Effect.Effect<A, E, R>) {
    if (!binding) return yield* action;
    const { providerId } = binding;
    const check: PublicationEngineCheck = { kind: "call", binding };
    const result = yield* action.pipe(
      Effect.provideService(CurrentPublicationEngine, check),
      // A registry refusal after selection is not an engine outage.
      mapFailures((cause) =>
        !check.confirm &&
        (cause instanceof ProviderUnavailableError || cause instanceof ProviderInternalError)
          ? verificationError(providerId, cause)
          : cause,
      ),
      // Recovery must also fence a failed observation. An import failure already carries the
      // caller's error or the failed phase; never replace either with a cleanup probe.
      Effect.tapError(() => (binding.key === undefined && check.confirm ? check.confirm : Effect.void)),
    );
    if (!check.confirm)
      return yield* new VolumeOperationError({
        providerId,
        operation: "verifyPublicationEngine",
        message: "The provider did not verify the engine that began the restore.",
        remediation: snapshotRecoveryAdvice,
      });
    yield* check.confirm;
    return result;
  });

type PublicationClient = SnapshotEngine & Pick<ProviderDataPlaneOptions, "redactor">;

/** Only the client doing the work can supply the live proof, never a cached provider identity. */
const publicationClient = Effect.fnUntraced(function* (
  client: PublicationClient,
  kind: "import" | "observe",
) {
  const check = yield* CurrentPublicationEngine;
  if (!check) return;
  const { binding } = check;
  const operation = binding.key === undefined ? "verifyPublicationEngine" : "restoreVolume";
  if (client.providerId !== binding.providerId)
    return yield* verificationFailure(client, operation, "The publication provider changed.");
  // A best-effort cleanup can absorb a failed probe. Never let a later success repair that proof.
  const proof: Verification =
    check.kind === "call" && (binding.key === undefined || kind === "import") ? check : {};
  const probe = confirmSnapshotEngine({ ...client, identity: binding.identity }, operation).pipe(
    mapFailures((cause) => {
      const error = redactProviderError(cause, client.redactor);
      return error._tag === "VolumeOperationError" && error.operation === operation
        ? error
        : verificationError(binding.providerId, error);
    }),
    Effect.tapCauseIf(Cause.hasFails, (cause) =>
      Effect.sync(() => {
        proof.failure ??= cause;
      }),
    ),
  );
  const confirm = Effect.suspend(() => (proof.failure ? Effect.failCause(proof.failure) : probe));
  proof.confirm = confirm;
  yield* confirm;
  const confirmOnReturn = () => {
    if (proof === check) return Effect.void;
    // A source-only binding has no target successor to verify after disposal.
    // Keep any failed helper proof without probing a completed import again.
    if (kind === "import" && check.kind === "transaction" && binding.key === undefined)
      return proof.failure ? Effect.failCause(proof.failure) : Effect.void;
    return confirm;
  };
  const target = kind === "import" ? binding.volumes?.find(({ key }) => key === binding.key) : undefined;
  const confirmTarget =
    target &&
    ((locator: VolumeLocator) =>
      target.confirm(client, confirm).pipe(Effect.andThen(target.requirePresent(locator))));
  return { kind, binding, confirm, confirmTarget, confirmOnReturn };
});

export const onPublicationEngine = (client: PublicationClient, role: "observe" | "import" = "observe") =>
  Effect.fnUntraced(function* <A, E, R>(action: Effect.Effect<A, E, R>) {
    const local = yield* publicationClient(client, role);
    if (!local) return yield* action;
    // Locators and loaders inside an import must not replace the extractor's proof at beforeCommit.
    const result = yield* action.pipe(Effect.provideService(CurrentPublicationEngine, local));
    yield* local.confirmOnReturn();
    return result;
  });

export const onPublicationStream =
  (client: PublicationClient) =>
  <A, E, R>(stream: Stream.Stream<A, E, R>) =>
    Stream.unwrap(
      publicationClient(client, "observe").pipe(
        Effect.map((local) =>
          local ? stream.pipe(Stream.provideService(CurrentPublicationEngine, local)) : stream,
        ),
      ),
    );
