import { Effect, Result } from "effect";
import { sha256Hex } from "../digest/index.ts";
import { AppPlacementError } from "../errors/app.ts";
import type { AppRef, AppliedAppPlan, EngineIdentity, ProviderId } from "../schema/index.ts";
import type { RuntimeProviderShape } from "../services/provider.ts";

/** Windows named-pipe spelling shared by the transport adapters and endpoint identity. */
export const normalizeNamedPipePath = (socketPath: string): string => {
  if (!socketPath.startsWith("npipe:")) return socketPath;
  const pipePath = socketPath.slice("npipe:".length);
  const [, desktopPipe] = pipePath.match(/^\/{2,4}\.\/pipe\/(.+)$/u) ?? [];
  return desktopPipe === undefined ? pipePath : `\\\\.\\pipe\\${desktopPipe.replaceAll("/", "\\")}`;
};

/** A URL-shaped Docker endpoint's explicit API prefix, which may be secret. */
export const explicitDockerApiPrefixFromHost = (dockerHost: string): string | undefined => {
  const url = dockerHttpBaseUrl(dockerHost);
  if (!url.startsWith("http://") && !url.startsWith("https://")) return undefined;
  return URL.parse(url)?.pathname.replace(/\/+$/u, "") || undefined;
};

/** The HTTP base URL a Docker endpoint reaches over TCP. */
export const dockerHttpBaseUrl = (dockerHost: string): string => {
  if (dockerHost.startsWith("tcp://")) return `http://${dockerHost.slice("tcp://".length)}`;
  return dockerHost;
};

/** One spelling per socket, so every provider that reaches the same engine shares a key. */
export const dockerApiEndpointKey = (dockerHost: string): string => {
  if (dockerHost.startsWith("npipe:") || dockerHost.startsWith("\\\\.\\pipe\\")) {
    return `npipe:${normalizeNamedPipePath(dockerHost)}`;
  }
  if (dockerHost.startsWith("unix://")) return `unix:${dockerHost.slice("unix://".length)}`;
  if (dockerHost.startsWith("/")) return `unix:${dockerHost}`;
  const tcp = dockerHost.startsWith("tcp://");
  if (!tcp && !dockerHost.startsWith("http://") && !dockerHost.startsWith("https://")) return dockerHost;
  const parsed = URL.parse(dockerHttpBaseUrl(dockerHost));
  return parsed === null ? dockerHost : `${tcp ? "tcp:" : parsed.protocol}//${parsed.host}`;
};

const connectionLabel = (endpoint: string, recorded = false): string => {
  const url = URL.parse(endpoint);
  // Remote connection strings can carry credentials, including in userinfo and query parameters.
  if (url === null)
    return endpoint.startsWith("/") || endpoint.startsWith("\\\\.\\pipe\\") ? endpoint : "unknown endpoint";
  if (url.protocol === "unix:" || url.protocol === "npipe:")
    return `${url.protocol}//${url.host}${url.pathname}`;
  // A proxy can route different prefixes to different daemons, but the prefix itself can be secret.
  const prefix = explicitDockerApiPrefixFromHost(endpoint);
  const address = `${url.protocol}//${url.host}`;
  if (prefix !== undefined) return `${address}#prefix=${sha256Hex(prefix)}`;
  return recorded && /^#prefix=[a-f0-9]{64}$/u.test(url.hash) ? address + url.hash : address;
};

/** The redacted connection spelling a message may name, preserving a recorded prefix digest. */
export const engineEndpointDisplay = (endpoint: string): string => connectionLabel(endpoint, true);

/** The identity a provider records from its construction-time observation. */
export const engineIdentityFor = (parts: readonly string[], endpoint: string): EngineIdentity => ({
  fingerprint: sha256Hex(JSON.stringify(parts)),
  endpoint: connectionLabel(endpoint),
});

const canonicalConnection = (endpoint: string): string | undefined => {
  const label = engineEndpointDisplay(endpoint);
  if (label === "unknown endpoint") return undefined;
  return dockerApiEndpointKey(dockerHttpBaseUrl(label)) + (URL.parse(label)?.hash ?? "");
};

/** Only a verified Podman marker can stand for the storage behind a socket. */
export const isPodmanStorageIdentity = (identity: EngineIdentity | undefined): identity is EngineIdentity =>
  identity !== undefined && /^podman-storage-v1:[a-f0-9]{64}$/u.test(identity.fingerprint);

// A Docker replacement at the same address can reconcile; a Podman marker follows its store.
export const matchesEnginePlacement = (recorded: EngineIdentity, current: EngineIdentity): boolean => {
  // A versioned storage claim cannot reconcile through an address. In particular, a legacy
  // hostname/path claim is not silently upgraded when a marker is first initialized there.
  if (recorded.fingerprint.startsWith("podman-storage-") || current.fingerprint.startsWith("podman-storage-"))
    return isPodmanStorageIdentity(recorded) && recorded.fingerprint === current.fingerprint;
  if (recorded.fingerprint === current.fingerprint) return true;
  const endpoint = canonicalConnection(recorded.endpoint);
  return endpoint !== undefined && endpoint === canonicalConnection(current.endpoint);
};

export const destroyCommand = (app: Pick<AppRef, "kind" | "id">, provider: ProviderId): string => {
  switch (app.kind) {
    case "global":
      return `lando global:destroy --provider=${provider} --yes`;
    case "scratch":
      return `lando scratch:destroy ${app.id} --keep-volumes --yes`;
    case "user":
      return `lando destroy --provider=${provider} --keep-data --yes`;
  }
};

export type EnginePlacementRecord = Pick<AppliedAppPlan, "id" | "provider" | "root" | "engineIdentity"> &
  Partial<Pick<AppliedAppPlan, "fileSync">>;

export interface EnginePlacementCheck {
  readonly provider: {
    readonly id: string;
    readonly engineIdentity?: EngineIdentity | undefined;
    readonly requiresStorageMarker?: boolean;
  };
  readonly kind: AppRef["kind"];
  readonly records: readonly (EnginePlacementRecord | undefined)[];
}

/** Podman requires exact marker evidence on both sides; Docker retains endpoint reconciliation. */
export const enginePlacementMismatch = (input: EnginePlacementCheck): AppPlacementError | undefined => {
  const current = input.provider.engineIdentity;
  for (const plan of input.records) {
    if (plan === undefined || plan.provider !== input.provider.id) continue;
    const recorded = plan.engineIdentity;
    const requiresMarker =
      input.provider.requiresStorageMarker ||
      recorded?.fingerprint.startsWith("podman-storage-") ||
      current?.fingerprint.startsWith("podman-storage-");
    if (requiresMarker) {
      if (isPodmanStorageIdentity(recorded) && recorded.fingerprint === current?.fingerprint) continue;
    } else if (recorded === undefined || current === undefined || matchesEnginePlacement(recorded, current)) {
      continue;
    }
    const app = { kind: input.kind, root: plan.root, id: plan.id };
    const owningEndpoint = recorded === undefined ? undefined : engineEndpointDisplay(recorded.endpoint);
    const unbound = requiresMarker && !isPodmanStorageIdentity(recorded);
    const unobserved = requiresMarker && !unbound && !isPodmanStorageIdentity(current);
    let reconnect = unbound
      ? "The applied record has no verified Podman storage marker; reconnecting to its old address cannot prove ownership"
      : owningEndpoint === undefined
        ? "Restore the original engine and its applied record"
        : `Restore the connection to ${owningEndpoint}`;
    if (!unbound && input.provider.id === "docker")
      reconnect += " with `docker context use <name>` or by setting DOCKER_HOST";
    else if (!unbound && input.provider.id === "podman") reconnect += " by setting DOCKER_HOST";
    const protectedByFileSync = input.kind === "user" && (plan.fileSync?.length ?? 0) > 0;
    const fileSyncNextStep = unbound
      ? ". Lando keeps this applied record because the app uses accelerated file sync; a legacy record cannot be verified."
      : ". Lando keeps this record because the app uses accelerated file sync.";
    const nextStep = unobserved
      ? " and retry once the runtime is reachable."
      : protectedByFileSync
        ? fileSyncNextStep
        : input.kind === "scratch"
          ? `. If that engine is gone, run \`lando scratch:destroy ${app.id}\` to retire the scratch. Anything left on the old engine is not removed.`
          : `. If that engine is gone, run \`${destroyCommand(app, plan.provider)}\` to drop Lando's record. Anything left on the old engine is not removed.`;
    return new AppPlacementError({
      app,
      desiredProviderId: input.provider.id,
      realizedProviderId: plan.provider,
      message: unbound
        ? `App ${plan.id} has no verified Podman storage marker in its applied record.`
        : unobserved
          ? `Lando could not observe the engine storage marker for app ${plan.id}.`
          : owningEndpoint === undefined || current === undefined
            ? `The connected engine could not be verified as the owner of app ${plan.id}.`
            : `App ${plan.id} was realized at ${owningEndpoint}, but ${engineEndpointDisplay(current.endpoint)} now connects to a different engine.`,
      remediation: reconnect + nextStep,
    });
  }
  return undefined;
};

type EngineObservation = Pick<RuntimeProviderShape, "engineIdentity" | "readEngineIdentity">;

/** A failed fresh marker read is unknown, not the construction-time observation. */
export const readCurrentEngine = (provider: EngineObservation): Effect.Effect<EngineIdentity | undefined> =>
  provider.readEngineIdentity === undefined
    ? Effect.succeed(provider.engineIdentity)
    : provider.readEngineIdentity.pipe(
        Effect.map((identity) => (isPodmanStorageIdentity(identity) ? identity : undefined)),
      );

/** Read-only unless the caller authorizes idle preparation; preparation is never proof. */
export const observeEnginePlacement = Effect.fnUntraced(function* <E = never>(
  input: Omit<EnginePlacementCheck, "provider"> & {
    readonly provider: Pick<RuntimeProviderShape, "id"> &
      EngineObservation &
      Partial<Pick<RuntimeProviderShape, "getStatus">>;
    readonly prepareIdle?: Effect.Effect<void, E> | undefined;
  },
): Effect.fn.Return<AppPlacementError | undefined, E> {
  const { provider, kind, prepareIdle } = input;
  const records = input.records.filter((plan) => plan?.provider === provider.id);
  if (records.length === 0) return undefined;
  let current = yield* readCurrentEngine(provider);
  if (
    current === undefined &&
    provider.readEngineIdentity !== undefined &&
    provider.getStatus !== undefined &&
    prepareIdle !== undefined &&
    records.every((plan) => isPodmanStorageIdentity(plan?.engineIdentity))
  ) {
    const status = yield* Effect.result(provider.getStatus);
    if (Result.isSuccess(status) && status.success.state === "idle") {
      yield* prepareIdle;
      current = yield* readCurrentEngine(provider);
    }
  }
  return enginePlacementMismatch({
    provider: {
      id: provider.id,
      engineIdentity: current,
      requiresStorageMarker: provider.readEngineIdentity !== undefined,
    },
    kind,
    records,
  });
});
