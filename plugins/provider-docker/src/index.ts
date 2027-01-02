import {
  type HostProxyContainerTarget,
  type PreservedPathVerdict,
  buildProviderCapabilities,
  decodeProviderCapabilitiesFor,
  engineInfoArchitecture,
  engineInfoRootless,
  engineInfoUsernsRemap,
  hostProxyCapabilities,
  hostProxyContainerTargets,
  withPreservedPathVerdict,
} from "@lando/container-runtime/capabilities";
import {
  assembleContainerRuntimeProvider,
  makeAppliedPlanServiceList,
} from "@lando/container-runtime/container-provider";
import { volumeCreationLabels } from "@lando/container-runtime/data-plane";
import {
  dockerLifecycleDialect,
  dockerPullDialect,
  dockerWaitDialect,
} from "@lando/container-runtime/dialect";
import {
  type DockerApiClient,
  type DockerClientEndpoint,
  isDockerApiVersionError,
  makeDockerApiClient as makeRuntimeDockerApiClient,
} from "@lando/container-runtime/docker/api-client";
import { compareDockerApiVersion } from "@lando/container-runtime/docker/api-version";
import type {
  DockerFeatureApiVersion,
  EngineApiClient,
  ProviderErrorContext,
} from "@lando/container-runtime/engine-api";
import { dockerEngineIdentity, isPodmanCompat } from "@lando/container-runtime/engine-identity";
import { isEngineSilent } from "@lando/container-runtime/engine-liveness";
import type { ResolveContainerHelper } from "@lando/container-runtime/log-source-binding";
import {
  type BringUpOptions,
  type StartFailureRemediation,
  isMissingImageCreateResponse,
} from "@lando/container-runtime/podman/bring-up";
import { composeKnobsForDialect } from "@lando/container-runtime/podman/compose-knobs";
import { guardApprovedStorage } from "@lando/container-runtime/podman/reclaimable-storage";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
import {
  guardDockerStorage,
  makeResourceOwnershipStore,
  noPlanErrorFactory,
  providerHostInputs,
  withTeardownStorage,
} from "@lando/container-runtime/provider-assembly";
import { preflightRecordedPurge } from "@lando/container-runtime/purge-placement";
import {
  httpStatusOf,
  runtimeDiagnosticContext,
  standaloneSecretsRedactor,
} from "@lando/container-runtime/redact";
import { mapFailures } from "@lando/sdk/command-result";
import { normalizeNamedPipePath } from "@lando/sdk/engine-placement";
import { ProviderCapabilityError, ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { LogFileAccess } from "@lando/sdk/log-follow";
import { type PluginStateStore, definePlugin } from "@lando/sdk/plugins";
import {
  type AgentSocketBridgeInput,
  type AppPlanBase,
  type HostPlatform,
  PluginManifest,
  type ProviderCapabilities,
  ProviderId,
  hostPlatformFamily,
} from "@lando/sdk/schema";
import { PathsService, RuntimeProvider, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Layer, Result, Schema, Stream } from "effect";
import packageJson from "../package.json";

import { AGENT_RELAY_IMAGE, makeDockerDesktopAgentSocketBridge } from "./agent-socket-relay.ts";
import {
  listAppliedPlans,
  loadAppliedPlanStrict,
  persistAppliedPlan,
  pruneAppliedPlan,
  removeAppliedPlan,
} from "./applied-state.ts";
import {
  type DockerEndpoint,
  type UnsupportedDockerEndpointError,
  endpointLabel,
  resolveDockerHost,
  unsupportedEndpointDetails,
} from "./docker-endpoint.ts";
import { dockerEndpointCheck } from "./docker-endpoint-check.ts";
import { makeIptablesForwardCheck } from "./iptables-forward-check.ts";
import { plaintextEndpointWarning } from "./plaintext-endpoint.ts";
import {
  dockerRuntimeForEndpoint,
  dockerSocketAccessRemediation,
  unreachableDockerRemediation,
} from "./runtime-hint.ts";

export type {
  DockerApiClient,
  DockerHttpRequest,
  DockerHttpResponse,
  DockerTransport,
} from "@lando/container-runtime/docker/api-client";
export type { DockerTlsMaterial } from "@lando/container-runtime/docker/tls";
export { scratchLabelsForPlan } from "@lando/container-runtime/podman/bring-up";
export {
  appliedPlanPath,
  appliedPlansDir,
  listAppliedPlans,
  loadAppliedPlanStrict,
  persistAppliedPlan,
  pruneAppliedPlan,
  removeAppliedPlan,
} from "./applied-state.ts";
export { type DockerEndpoint, resolveDockerHost } from "./docker-endpoint.ts";

export const PLUGIN_NAME = "@lando/provider-docker" as const;

const PROVIDER_ID = "docker";

const DOCKER_CTX_BASE = {
  providerId: "docker",
  remediation:
    "Run `lando doctor --provider=docker` to inspect the Docker provider, then retry `lando start`.",
  pullNetworkRemediation:
    "Docker could not make a trusted connection to the registry. Docker pulls with its own proxy, certificate, and mirror settings, not Lando's. In Docker Desktop, change them under Settings > Resources > Proxies and Settings > Docker Engine, and add certificates to the system trust store. For Docker Engine, use `/etc/docker/daemon.json` and `/etc/docker/certs.d`. Restart Docker, then retry.",
} as const;

const dockerContextForEnv = (env: ProviderErrorContext["env"]): ProviderErrorContext => ({
  ...DOCKER_CTX_BASE,
  env,
  redactor: standaloneSecretsRedactor(env),
});

const IMAGE_MISSING_REMEDIATION =
  "The image is not present on this Docker engine and could not be pulled. Run `lando doctor --provider=docker` to inspect the Docker provider, then retry `lando start`.";

export interface ProviderLayerOptions {
  readonly dockerApi?: DockerApiClient;
  /** Test seam: receives the resolved endpoint, including whether and how it uses TLS. */
  readonly dockerApiFactory?: (endpoint: DockerEndpoint) => DockerApiClient;
  readonly dockerHost?: string;
  readonly platform?: HostPlatform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly eventService?: BringUpOptions["eventService"];
  readonly logFileAccess?: LogFileAccess;
  readonly locateContainerHelper?: ResolveContainerHelper;
  readonly resolveContainerHelper?: ResolveContainerHelper;
  readonly appliedPlanState?: PluginStateStore;
  readonly appliedPlanStateDir?: string;
  readonly sanitizeAppliedPlan?: (plan: AppPlanBase) => AppPlanBase;
  /** Lando user-data root; file-mode bind copies live beneath it. */
  readonly userDataRoot?: string;
  /** File-mode bind staging root without enabling data-root ownership scoping (used by SDK contract harnesses). */
  readonly fileModeStagingRoot?: string;
}

export const isNpipeDockerHost = (dockerHost: string): boolean => dockerHost.startsWith("npipe:");

export const npipeSocketPath = normalizeNamedPipePath;

const isVmMediatedDockerHost = (platform: HostPlatform, dockerHost: string): boolean => {
  const family = hostPlatformFamily(platform);
  if (family === "darwin" || family === "win32") return true;
  if (
    dockerHost.startsWith("tcp://") ||
    dockerHost.startsWith("http://") ||
    dockerHost.startsWith("https://")
  ) {
    return true;
  }
  return dockerRuntimeForEndpoint(dockerHost, platform)?.vmMediated === true;
};

/**
 * The volume relay reaches its host broker through Docker Desktop's `host.docker.internal` gateway.
 * A Linux VM runtime without that gateway gets no delivery rather than one that cannot connect.
 */
const agentSocketDelivery = (
  platform: HostPlatform,
  dockerHost: string,
): "bind-directory" | "volume-relay" | undefined => {
  if (!isVmMediatedDockerHost(platform, dockerHost)) return "bind-directory";
  const runtime = dockerRuntimeForEndpoint(dockerHost, platform);
  return hostPlatformFamily(platform) === "linux" && runtime?.hostGateway === false
    ? undefined
    : "volume-relay";
};

/** Engine facts that only a live endpoint reports. Omitted facts take the conservative default. */
export interface DockerEngineFacts {
  readonly containerTargets?: ReadonlyArray<HostProxyContainerTarget>;
  readonly rootless?: boolean;
  readonly usernsRemap?: boolean;
  /**
   * The request API version in use reaches 1.44, where Docker honors `Healthcheck.StartInterval`.
   * Omitted when no live endpoint answered, so the declaration cannot know yet.
   */
  readonly healthStartInterval?: boolean;
  /**
   * The request API version in use reaches 1.45, where Docker mounts a volume's `Subpath`. Older
   * engines ignore the field and mount the volume's root.
   */
  readonly volumeSubpath?: boolean;
}

const healthStartIntervalLiveRemediation =
  "Lando declares `start_interval` only after it verifies live that Docker Engine speaks API 1.44 or newer (Docker Engine 25 and later); start Docker and rerun the command.";

const healthStartIntervalOldApiRemediation =
  "Upgrade to Docker Engine 25 or newer (API 1.44), or unset DOCKER_API_VERSION when it pins an older API.";

const healthStartIntervalVerdict = (healthStartInterval: boolean | undefined): PreservedPathVerdict => {
  switch (healthStartInterval) {
    case true:
      return { _tag: "supported" };
    case undefined:
      return { _tag: "withheld", remediation: healthStartIntervalLiveRemediation };
    case false:
      return { _tag: "withheld", remediation: healthStartIntervalOldApiRemediation };
  }
};

export const dockerCapabilitiesForHost = (
  platform: HostPlatform,
  dockerHost: string,
  facts: DockerEngineFacts = {},
): ProviderCapabilities => {
  const { containerTargets = [], rootless = false, usernsRemap = false } = facts;
  // A VM-mediated endpoint hides the engine's identity facts. A rootless
  // Docker engine maps only container root to the host user, and a daemon
  // user namespace stores subordinate host ids, so neither can realize a
  // non-root project user. A local rootful engine writes real host ids and
  // can renumber a catalog account to them during the image build.
  const vmMediated = isVmMediatedDockerHost(platform, dockerHost);
  const agentDelivery = agentSocketDelivery(platform, dockerHost);
  const bindOwnership = vmMediated
    ? ("unknown" as const)
    : usernsRemap
      ? ("userns-remap" as const)
      : rootless
        ? ("root-is-host-user" as const)
        : ("host-ids" as const);
  const projectUserMapping =
    vmMediated || usernsRemap || rootless ? ("unsupported" as const) : ("image-renumber" as const);
  const capabilities = buildProviderCapabilities({
    bindMounts: true,
    serviceHealth: "native",
    artifactBuild: true,
    artifactPull: true,
    bindMountPerformance: vmMediated ? "slow" : "native",
    serializesVolumeCopyUp: false,
    volumeSnapshot: "none",
    dataRootResources: true,
    ...(facts.volumeSubpath === true ? { volumeSubpath: true } : {}),
    serviceFileCopy: "native",
    artifactExport: true,
    artifactImport: true,
    ephemeralMounts: true,
    tlsCertificates: "none",
    rootless,
    projectUserMapping,
    bindOwnership,
    architectureEmulation: platform === "darwin" || platform === "win32",
    composeSpec: "native",
    composeKnobs: { supported: composeKnobsForDialect("docker") },
    secretFiles: "writable-root",
    composeServiceFields: { supported: ["labels", "configs"] },
    authoredNetworks: true,
    appNetworkAttach: true,
    composeProjectFields: { supported: ["configs"] },
    providerExtensions: [],
    hostProxy: hostProxyCapabilities(platform, containerTargets, "host.docker.internal"),
    ...(agentDelivery === undefined ? {} : { agentSocket: { delivery: agentDelivery } }),
  });
  return withPreservedPathVerdict(
    capabilities,
    "healthcheck.start_interval",
    healthStartIntervalVerdict(facts.healthStartInterval),
  );
};

export const dockerCapabilitiesForPlatform = (platform: HostPlatform): ProviderCapabilities =>
  dockerCapabilitiesForHost(platform, "/var/run/docker.sock");

export const linuxDockerCapabilities = dockerCapabilitiesForHost("linux", "/var/run/docker.sock");
export const macosDockerCapabilities = dockerCapabilitiesForHost("darwin", "/var/run/docker.sock");
export const windowsDockerCapabilities = dockerCapabilitiesForHost("win32", "npipe://./pipe/docker_engine");

export const decodeProviderCapabilities = decodeProviderCapabilitiesFor(PROVIDER_ID);

const inspectEngine = (api: DockerApiClient, platform: HostPlatform, dockerHost = "/var/run/docker.sock") =>
  api.info.pipe(
    mapFailures((cause) =>
      cause instanceof ProviderInternalError
        ? new ProviderCapabilityError({
            providerId: PROVIDER_ID,
            operation: "capabilities",
            message: "Docker API info inspection failed.",
            capability: "docker-info",
            requiredValue: "Docker info response",
            cause,
            remediation:
              "Choose a provider that supports `docker-info`, or remove that requirement from the app.",
          })
        : cause,
    ),
    Effect.map((info) => {
      const engineArch = engineInfoArchitecture(info);
      const speaks = (floor: DockerFeatureApiVersion): boolean => {
        const version = api.requestApiVersion?.([floor]);
        return version !== undefined && (compareDockerApiVersion(version, floor) ?? -1) >= 0;
      };
      const capabilities = dockerCapabilitiesForHost(platform, dockerHost, {
        containerTargets: hostProxyContainerTargets(engineArch),
        rootless: engineInfoRootless(info) ?? false,
        usernsRemap: engineInfoUsernsRemap(info) ?? false,
        healthStartInterval: speaks("1.44"),
        volumeSubpath: speaks("1.45"),
      });
      const podmanCompat = isPodmanCompat(info);
      const engineIdentity = dockerEngineIdentity(info, dockerHost);
      return {
        capabilities,
        engineIdentity,
        podmanCompat,
        recognized: podmanCompat || engineIdentity !== undefined,
      };
    }),
  );

export const introspectProviderCapabilities = (
  api: DockerApiClient,
  platform: HostPlatform,
  dockerHost?: string,
) => inspectEngine(api, platform, dockerHost).pipe(Effect.map(({ capabilities }) => capabilities));

const dockerApiFor = (
  endpoint: DockerClientEndpoint,
  ctx: ProviderErrorContext,
  env?: ProviderErrorContext["env"],
): DockerApiClient => makeRuntimeDockerApiClient(endpoint, ctx, env === undefined ? undefined : { env });

/** A client for a resolved endpoint; it connects exactly as the endpoint's transport says. */
export const makeDockerApiClient = (endpoint: DockerClientEndpoint): DockerApiClient =>
  dockerApiFor(endpoint, dockerContextForEnv({ ...process.env }));

const unsupportedEndpointUnavailable = (error: UnsupportedDockerEndpointError) =>
  new ProviderUnavailableError({
    providerId: PROVIDER_ID,
    operation: "select",
    message: error.message,
    remediation: error.remediation,
    details: { ...unsupportedEndpointDetails(error), reason: error.reason },
    cause: error,
  });

const isMissingImageDetails = (details: unknown): boolean => {
  if (typeof details !== "object" || details === null) return false;
  const retryStatus = Reflect.get(details, "retryStatus");
  const retryBody = Reflect.get(details, "retryBody");
  if (typeof retryStatus === "number" || typeof retryBody === "string") {
    return isMissingImageCreateResponse({
      status: typeof retryStatus === "number" ? retryStatus : 0,
      body: typeof retryBody === "string" ? retryBody : "",
    });
  }
  const status = Reflect.get(details, "status");
  const body = Reflect.get(details, "body");
  return isMissingImageCreateResponse({
    status: typeof status === "number" ? status : 0,
    body: typeof body === "string" ? body : "",
  });
};

const dockerStartFailureRemediation: StartFailureRemediation = ({ operation, details }) =>
  operation === "bringUp.create" && isMissingImageDetails(details) ? IMAGE_MISSING_REMEDIATION : undefined;

const makeNoPlanError = noPlanErrorFactory({
  providerId: PROVIDER_ID,
  implementer: "provider-docker",
  remediation: "Run `lando start` (or `lando app:start`) to start the app, then retry.",
});

export const makeRuntimeProvider = Effect.fnUntraced(function* (options: ProviderLayerOptions = {}) {
  const ctx = yield* runtimeDiagnosticContext({
    ...DOCKER_CTX_BASE,
    env: { ...(options.env ?? process.env) },
  });
  return yield* makeRuntimeProviderWithContext(options, ctx);
});

const makeRuntimeProviderWithContext = (
  options: ProviderLayerOptions,
  diagnosticCtx: ProviderErrorContext,
) => {
  if (options.platform === undefined) {
    return Effect.fail(
      new ProviderUnavailableError({
        providerId: PROVIDER_ID,
        operation: "select",
        message: "provider-docker construction requires the resolved host platform.",
        remediation: "Install or start Docker and confirm it can perform `select`, then re-run the command.",
      }),
    );
  }
  const platform = options.platform;
  const effectiveEnv = options.env ?? process.env;
  const endpoint = resolveDockerHost({
    platform,
    env: effectiveEnv,
    ...(options.dockerHost === undefined ? {} : { dockerHost: options.dockerHost }),
  });
  if (Result.isFailure(endpoint)) return Effect.fail(unsupportedEndpointUnavailable(endpoint.failure));
  const resolvedDockerHost = endpoint.success.host;
  const plaintextAdvisory = plaintextEndpointWarning(endpoint.success);
  const DOCKER_CTX: ProviderErrorContext = {
    ...diagnosticCtx,
    unreachableRemediation: unreachableDockerRemediation(resolvedDockerHost, platform),
    ...(endpoint.success.transport.kind === "socket"
      ? { socketAccessRemediation: dockerSocketAccessRemediation(resolvedDockerHost, platform) }
      : {}),
  };
  const dockerApi =
    options.dockerApi ??
    (options.dockerApiFactory === undefined
      ? dockerApiFor(endpoint.success, DOCKER_CTX, effectiveEnv)
      : options.dockerApiFactory(endpoint.success));
  const defaultFactoryConstruction =
    options.dockerApi === undefined && options.dockerApiFactory === undefined;
  return Effect.gen(function* () {
    const inspect = Effect.result(inspectEngine(dockerApi, platform, resolvedDockerHost));
    const initial = yield* inspect;
    if (Result.isFailure(initial) && !defaultFactoryConstruction) return yield* initial.failure;
    const observation =
      Result.isFailure(initial) &&
      initial.failure instanceof ProviderUnavailableError &&
      initial.failure.operation === "capabilities" &&
      httpStatusOf(initial.failure.details) === 503
        ? yield* inspect
        : initial;
    const inspected = Result.getOrUndefined(observation);
    const observed = inspected?.recognized === false ? undefined : inspected;
    const failure = Result.isFailure(observation) ? observation.failure : undefined;
    const unavailable =
      observed === undefined
        ? Effect.fail(
            new ProviderUnavailableError({
              providerId: PROVIDER_ID,
              operation: "select",
              message:
                failure === undefined
                  ? "Docker /info did not identify Docker or Podman when this provider was selected."
                  : "Docker engine identification failed when this provider was selected.",
              remediation: `${failure?.remediation ?? DOCKER_CTX.remediation} Select the provider again before retrying.`,
              ...(failure === undefined ? {} : { cause: failure }),
            }),
          )
        : undefined;
    const dockerIdentity = observed?.engineIdentity;
    // A held unclassified provider has no native or persisted mutation authority, even after recovery.
    const api: EngineApiClient =
      unavailable !== undefined
        ? { info: unavailable, request: () => unavailable, stream: () => Stream.unwrap(unavailable) }
        : dockerIdentity === undefined
          ? dockerApi
          : guardDockerStorage(dockerApi, { providerId: PROVIDER_ID, identity: dockerIdentity });
    const podmanStorage = observed?.podmanCompat
      ? makePodmanStorageIdentity(dockerApi, resolvedDockerHost, DOCKER_CTX)
      : undefined;
    const readEngineIdentity = podmanStorage?.read().pipe(Effect.catch(() => Effect.succeed(undefined)));
    const engineIdentity =
      readEngineIdentity === undefined ? observed?.engineIdentity : yield* readEngineIdentity;
    const assembled = assembleContainerRuntimeProvider({
      providerId: ProviderId.make(PROVIDER_ID),
      providerName: "Docker",
      platform,
      ctx: DOCKER_CTX,
      api,
      capabilities: observed?.capabilities ?? dockerCapabilitiesForHost(platform, resolvedDockerHost),
      serviceLogSources: (supported, base) => supported && base.serviceLogSources,
      dialect: {
        lifecycle: dockerLifecycleDialect,
        pull: dockerPullDialect,
        wait: dockerWaitDialect,
        volumeCreationLabels,
        retryCreateOnMissingImage: true,
        startFailureRemediation: dockerStartFailureRemediation,
      },
      appliedState: {
        ...(unavailable !== undefined || options.appliedPlanState === undefined
          ? {}
          : { store: options.appliedPlanState }),
        ...(options.sanitizeAppliedPlan === undefined ? {} : { sanitize: options.sanitizeAppliedPlan }),
        load: loadAppliedPlanStrict,
        persist: persistAppliedPlan,
        remove: removeAppliedPlan,
        noPlanError: makeNoPlanError,
      },
      endpointNamespace: resolvedDockerHost,
      daemonUrl: resolvedDockerHost,
      ...(podmanStorage === undefined ? {} : { podmanStorage }),
      ...(unavailable === undefined ? {} : { lifecycle: { wrap: () => unavailable } }),
      ...(engineIdentity === undefined ? {} : { engineIdentity }),
      userDataRoot: options.userDataRoot,
      fileModeStagingRoot: options.fileModeStagingRoot,
      env: effectiveEnv,
      ...(options.eventService === undefined ? {} : { eventService: options.eventService }),
      ...(options.logFileAccess === undefined ? {} : { logFileAccess: options.logFileAccess }),
      ...(options.locateContainerHelper === undefined
        ? {}
        : { locateContainerHelper: options.locateContainerHelper }),
      ...(options.resolveContainerHelper === undefined
        ? {}
        : { resolveContainerHelper: options.resolveContainerHelper }),
    });

    const makeAgentBridge = (api: EngineApiClient) =>
      makeDockerDesktopAgentSocketBridge({
        api,
        hostGateway: "host.docker.internal",
        relayImage: AGENT_RELAY_IMAGE,
        env: effectiveEnv,
      });
    const ready = dockerApi.info.pipe(Effect.andThen(unavailable ?? Effect.void));
    const openAgentSocketBridge = Effect.fnUntraced(function* (input: AgentSocketBridgeInput) {
      if (unavailable !== undefined) return yield* unavailable;
      if (readEngineIdentity === undefined) return yield* makeAgentBridge(api)(input);
      const current = yield* readEngineIdentity;
      if (
        current === undefined ||
        (engineIdentity !== undefined && current.fingerprint !== engineIdentity.fingerprint)
      )
        return yield* new ProviderUnavailableError({
          providerId: PROVIDER_ID,
          operation: "storage-identity",
          message: "Could not verify the Podman storage marker for the agent socket bridge.",
          remediation: "Restore the original Podman storage connection and retry.",
        });
      const expected = engineIdentity ?? current;
      return yield* withTeardownStorage(
        { providerId: PROVIDER_ID, identity: expected },
        makeAgentBridge({
          info: api.info,
          ...guardApprovedStorage(api, { providerId: PROVIDER_ID, expected, read: readEngineIdentity }),
        })(input),
      );
    });

    return {
      id: PROVIDER_ID,
      displayName: "Docker Runtime Provider",
      version: packageJson.version,
      platform,
      runtimeIdentity: resolvedDockerHost,
      ...(readEngineIdentity === undefined ? {} : { readEngineIdentity }),
      ...(engineIdentity === undefined ? {} : { engineIdentity }),
      ...(plaintextAdvisory === undefined ? {} : { advisories: [plaintextAdvisory] }),
      capabilities: assembled.capabilities,
      ...(agentSocketDelivery(platform, resolvedDockerHost) === "volume-relay"
        ? { openAgentSocketBridge }
        : {}),
      isAvailable: ready.pipe(
        Effect.as(true),
        Effect.catch((error) =>
          isDockerApiVersionError(error) ||
          (error instanceof ProviderUnavailableError && isEngineSilent(error))
            ? Effect.fail(error)
            : Effect.succeed(false),
        ),
      ),
      appliedPlans:
        options.appliedPlanState === undefined || options.appliedPlanStateDir === undefined
          ? Effect.succeed([])
          : listAppliedPlans(options.appliedPlanState, options.appliedPlanStateDir).pipe(
              Effect.map(({ plans }) => plans),
            ),
      setup: Effect.fn("RuntimeProvider.setup")(() => Effect.void),
      getStatus: ready.pipe(Effect.as({ state: "running" as const, message: "ready" })),
      getVersions: dockerApi.info.pipe(
        Effect.map((info) => {
          const runtime =
            typeof info === "object" && info !== null ? Reflect.get(info, "ServerVersion") : undefined;
          return typeof runtime === "string" && runtime.length > 0
            ? { provider: packageJson.version, runtime }
            : { provider: packageJson.version };
        }),
        Effect.catch(() => Effect.succeed({ provider: packageJson.version })),
      ),
      ...assembled.operations,
      ...(unavailable === undefined ? {} : { cleanupOwnedResources: () => unavailable }),
      list: makeAppliedPlanServiceList({
        api,
        ctx: DOCKER_CTX,
        providerId: ProviderId.make(PROVIDER_ID),
        loadPlans:
          options.appliedPlanState === undefined || options.appliedPlanStateDir === undefined
            ? Effect.sync(() => [...assembled.planState.appliedPlans.plans.values()])
            : listAppliedPlans(options.appliedPlanState, options.appliedPlanStateDir).pipe(
                Effect.map(({ plans }) => plans),
              ),
        probeWhenEmpty: true,
      }),
    } satisfies RuntimeProviderShape;
  });
};

export const layer = (options: ProviderLayerOptions = {}) =>
  Layer.effect(RuntimeProvider, makeRuntimeProvider(options));

export const layerDefault = layer();

export const manifest = Schema.decodeSync(PluginManifest)({
  name: PLUGIN_NAME,
  version: packageJson.version,
  api: 4,
  requires: { "@lando/core": "^4.0.0" },
  description: "Reference Docker RuntimeProvider implementation.",
  enabled: true,
  contributes: { providers: [PROVIDER_ID] },
  entry: "./src/index.ts",
});

const runtimeProviderId = ProviderId.make(PROVIDER_ID);

export const plugin = definePlugin({
  name: manifest.name,
  manifest,
  runtimeProviders: new Map([
    [
      runtimeProviderId,
      {
        id: runtimeProviderId,
        purge: Effect.fn("Docker.preflightPurge")(function* (input) {
          const resolved = resolveDockerHost(input);
          const ctx = dockerContextForEnv(input.env);
          const scope = { ...input, pluginId: PLUGIN_NAME };
          // Like an engine that does not answer: never substitute the default socket for it.
          if (Result.isFailure(resolved)) {
            return yield* preflightRecordedPurge(
              ctx,
              scope,
              { list: listAppliedPlans, remove: removeAppliedPlan },
              {
                kind: "skipped" as const,
                endpoint: endpointLabel(resolved.failure),
                reason: resolved.failure.message,
              },
            );
          }
          const endpoint = resolved.success.host;
          return yield* preflightRecordedPurge(
            ctx,
            scope,
            { list: listAppliedPlans, remove: removeAppliedPlan },
            {
              api: dockerApiFor(resolved.success, ctx, input.env),
              endpoint,
              dialect: "docker",
            },
          );
        }),
        declaredCapabilities: dockerCapabilitiesForPlatform,
        resourceOwnership: (ctx, root) =>
          makeResourceOwnershipStore(PROVIDER_ID, ctx.stateStore).summary(root),
        appliedStateInventory: (ctx, scope) =>
          Effect.flatMap(PathsService, (paths) =>
            listAppliedPlans(ctx.stateStore, paths.pluginStateDir(PLUGIN_NAME), scope),
          ),
        readAppliedPlanStrict: (ctx, appId) => loadAppliedPlanStrict(ctx.stateStore, appId),
        pruneAppliedPlan: (ctx, target) => pruneAppliedPlan(ctx.stateStore, target),
        make: Effect.fn("RuntimeProvider.make")(function* (ctx) {
          const {
            paths,
            platform,
            env,
            locateContainerHelper,
            resolveContainerHelper,
            sanitizeAppliedPlan,
            eventService,
          } = yield* providerHostInputs;
          return yield* makeRuntimeProvider({
            platform,
            env,
            ...(eventService === undefined ? {} : { eventService }),
            locateContainerHelper,
            resolveContainerHelper,
            appliedPlanState: ctx.stateStore,
            appliedPlanStateDir: paths.pluginStateDir(PLUGIN_NAME),
            sanitizeAppliedPlan,
            userDataRoot: paths.roots.userDataRoot,
          });
        }),
      },
    ],
  ]),
  doctorChecks: [dockerEndpointCheck, makeIptablesForwardCheck()],
});
