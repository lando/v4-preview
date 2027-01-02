import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { FileSyncStopError } from "@lando/sdk/errors";
import type { EngineIdentity } from "@lando/sdk/schema";
import type { FileSyncEngineShape, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";

type StorageClaim = {
  readonly appId: string;
  readonly engineId: string;
  readonly engineIdentity?: EngineIdentity;
  readonly source: "journal" | "applied plan";
};

type FileSyncStorage = {
  readonly proof: NonNullable<Parameters<typeof withTeardownStorage>[0]>;
  readonly check: Effect.Effect<void, FileSyncStopError>;
};

export const usesFileSyncStorageMarker = (provider: RuntimeProviderShape, recorded?: EngineIdentity) =>
  provider.readEngineIdentity !== undefined ||
  isPodmanStorageIdentity(provider.engineIdentity) ||
  isPodmanStorageIdentity(recorded);

export const retainsIdleFileSyncHistory = (engine: FileSyncEngineShape) =>
  engine.appLifecycle !== undefined || engine.sessionsPersistAcrossProcesses === true;

/** Provider and session identity do not prove that the connected store owns sync history. */
export const verifyFileSyncStorage = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  { appId, engineId, engineIdentity, source }: StorageClaim,
): Effect.fn.Return<FileSyncStorage | undefined, FileSyncStopError> {
  const read = provider.readEngineIdentity;
  if (!usesFileSyncStorageMarker(provider, engineIdentity)) return undefined;

  const refusal = (message: string) =>
    new FileSyncStopError({
      engineId,
      sessionRef: appId,
      message,
      remediation: isPodmanStorageIdentity(engineIdentity)
        ? "Keep the app records and sync history. Restore verifiable access to the Podman storage that owns them before retrying."
        : "Keep the app records, targets, and sync history. Without a recorded marker, reconnecting does not prove ownership.",
    });
  if (!isPodmanStorageIdentity(engineIdentity))
    return yield* refusal(`The ${source} lacks a verified Podman storage marker.`);
  if (read === undefined) return yield* refusal("The provider cannot read a fresh Podman storage marker.");

  const check = read.pipe(
    Effect.flatMap((current) =>
      current?.fingerprint === engineIdentity.fingerprint
        ? Effect.void
        : Effect.fail(refusal(`The connected Podman storage does not match the ${source}.`)),
    ),
  );
  yield* check;
  return { proof: { providerId: provider.id, identity: engineIdentity }, check };
});

/** Recheck after deferred work such as hooks, and bind the same proof through native writes. */
export const withFileSyncStorage = <A, E, R>(
  storage: FileSyncStorage | undefined,
  body: Effect.Effect<A, E, R>,
) =>
  storage === undefined ? body : withTeardownStorage(storage.proof, storage.check.pipe(Effect.andThen(body)));
