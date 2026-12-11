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
import { assembleContainerRuntimeProvider } from "@lando/container-runtime/container-provider";
import { volumeCreationLabels } from "@lando/container-runtime/data-plane";
import {
  dockerLifecycleDialect,
  dockerPullDialect,
  dockerWaitDialect,
} from "@lando/container-runtime/dialect";
import {
  type DockerApiClient,
  type DockerHttpRequest,
  type DockerHttpResponse,
  isDockerApiVersionError,
  makeDockerApiClient as makeRuntimeDockerApiClient,
} from "@lando/container-runtime/docker/api-client";
import { compareDockerApiVersion } from "@lando/container-runtime/docker/api-version";
import type { ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { apiResponseFailure, parseEngineJson } from "@lando/container-runtime/engine-errors";
import { dockerEngineIdentity } from "@lando/container-runtime/engine-identity";
import { makeEnsureImage } from "@lando/container-runtime/image-ensure";
import { APP_LABEL, APP_ROOT_LABEL, SCRATCH_LABEL, SERVICE_LABEL } from "@lando/container-runtime/labels";
import type { ResolveContainerHelper } from "@lando/container-runtime/log-source-binding";
import {
  type BringUpOptions,
  type StartFailureRemediation,
  isMissingImageCreateResponse,
} from "@lando/container-runtime/podman/bring-up";
import { composeKnobsForDialect } from "@lando/container-runtime/podman/compose-knobs";
import {
  mountObservationFromInspect,
  publicationObservationFromInspect,
  stopObservationFromInspect,
} from "@lando/container-runtime/podman/inspect";
import { containerConsoleLogs } from "@lando/container-runtime/podman/logs";
import {
  makeResourceOwnershipStore,
  notImplementedError,
  providerHostInputs,
} from "@lando/container-runtime/provider-assembly";
import { preflightRecordedPurge } from "@lando/container-runtime/purge-placement";
import {
  redactDetails,
  redactString,
  redactorFor,
  runtimeDiagnosticContext,
  standaloneSecretsRedactor,
  withApiReason,
} from "@lando/container-runtime/redact";
import { parkedRunObservation, runObservationFromListState } from "@lando/container-runtime/run-observation";
import { mapFailures } from "@lando/sdk/command-result";
import { normalizeNamedPipePath } from "@lando/sdk/engine-placement";
import { ProviderCapabilityError, ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { LogFileAccess } from "@lando/sdk/log-follow";
import { type PluginStateStore, definePlugin } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  type AppPlanBase,
  type HostPlatform,
  PluginManifest,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  hostPlatformFamily,
} from "@lando/sdk/schema";
import {
  PathsService,
  RuntimeProvider,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { Effect, Layer, Result, Schema, Stream } from "effect";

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
import { dockerRuntimeForEndpoint, unreachableDockerRemediation } from "./runtime-hint.ts";

export type {
  DockerApiClient,
  DockerHttpRequest,
  DockerHttpResponse,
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
export {
  type DockerEndpoint,
  type DockerTransport,
  PLAIN_DOCKER_TRANSPORT,
  resolveDockerHost,
} from "./docker-endpoint.ts";

export const PLUGIN_NAME = "@lando/provider-docker" as const;

const PROVIDER_ID = "docker";

const DOCKER_CTX_BASE = {
  providerId: "docker",
  remediation:
    "Run `lando doctor --provider=docker` to inspect the Docker provider, then retry `lando start`.",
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
  readonly resolveContainerHelper?: ResolveContainerHelper;
  readonly appliedPlanState?: PluginStateStore;
  readonly appliedPlanStateDir?: string;
  readonly sanitizeAppliedPlan?: (plan: AppPlanBase) => AppPlanBase;
  /** Lando user-data root; file-mode bind copies live beneath it. */
  readonly userDataRoot?: string;
  /** File-mode bind staging root without enabling data-root ownership scoping (used by SDK contract harnesses). */
  readonly fileModeStagingRoot?: string;
}

const unavailable = (
  operation: string,
  message: string,
  details: unknown,
  cause: unknown,
  remediation: string | undefined,
  ctx: ProviderErrorContext,
) => {
  const redactor = redactorFor(ctx);
  return new ProviderUnavailableError({
    providerId: PROVIDER_ID,
    operation,
    message: redactString(withApiReason(message, details, redactor), redactor),
    ...(details === undefined ? {} : { details: redactDetails(details, redactor) }),
    ...(cause === undefined ? {} : { cause }),
    remediation:
      remediation ??
      `Install or start Docker and confirm it can perform \`${operation}\`, then re-run the command.`,
  });
};

const internal = (
  operation: string,
  message: string,
  details: unknown,
  cause: unknown,
  ctx: ProviderErrorContext,
) => {
  const redactor = redactorFor(ctx);
  return new ProviderInternalError({
    providerId: PROVIDER_ID,
    operation,
    message: redactString(message, redactor),
    ...(details === undefined ? {} : { details: redactDetails(details, redactor) }),
    ...(cause === undefined ? {} : { cause }),
    remediation: `Re-run the command after checking Docker logs for the \`${operation}\` failure; if it persists, report the error with that operation name.`,
  });
};

const missingApi = (operation: string, ctx: ProviderErrorContext) =>
  unavailable(
    operation,
    `provider-docker ${operation} requires a Docker API client.`,
    undefined,
    undefined,
    `Ensure the Docker engine API is reachable, then retry \`${operation}\`.`,
    ctx,
  );

const parseJson = (
  response: DockerHttpResponse,
  operation: string,
  ctx: ProviderErrorContext,
): Effect.Effect<unknown, ProviderInternalError> =>
  Effect.try({
    try: () => (response.body.length === 0 ? {} : (JSON.parse(response.body) as unknown)),
    catch: (cause) => internal(operation, "Docker API returned malformed JSON.", response, cause, ctx),
  });

const request = Effect.fn("DockerApi.request")(
  (
    api: DockerApiClient,
    operation: string,
    input: DockerHttpRequest,
    ctx: ProviderErrorContext,
  ): Effect.Effect<DockerHttpResponse, ProviderUnavailableError | ProviderInternalError> =>
    api.request === undefined ? Effect.fail(missingApi(operation, ctx)) : api.request(input),
);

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
      const startIntervalVersion = api.requestApiVersion?.(["1.44"]);
      const capabilities = dockerCapabilitiesForHost(platform, dockerHost, {
        containerTargets: hostProxyContainerTargets(engineArch),
        rootless: engineInfoRootless(info) ?? false,
        usernsRemap: engineInfoUsernsRemap(info) ?? false,
        healthStartInterval:
          startIntervalVersion !== undefined &&
          (compareDockerApiVersion(startIntervalVersion, "1.44") ?? -1) >= 0,
      });
      return { capabilities, engineIdentity: dockerEngineIdentity(info, dockerHost) };
    }),
  );

export const introspectProviderCapabilities = (
  api: DockerApiClient,
  platform: HostPlatform,
  dockerHost?: string,
) => inspectEngine(api, platform, dockerHost).pipe(Effect.map(({ capabilities }) => capabilities));

type ClientEndpoint = Pick<DockerEndpoint, "host" | "transport">;

const dockerApiFor = (
  endpoint: ClientEndpoint,
  ctx: ProviderErrorContext,
  env?: ProviderErrorContext["env"],
): DockerApiClient =>
  makeRuntimeDockerApiClient(endpoint.host, ctx, {
    ...(env === undefined ? {} : { env }),
    ...(endpoint.transport.kind === "tls" ? { tls: endpoint.transport.material } : {}),
  });

/** A client for a resolved endpoint: a TLS endpoint cannot be reached without its material. */
export const makeDockerApiClient = (endpoint: ClientEndpoint): DockerApiClient =>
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

const dockerEnsureImage = (
  api: DockerApiClient,
  ctx: ProviderErrorContext,
): NonNullable<BringUpOptions["ensureImage"]> => makeEnsureImage(api, { ctx, dialect: dockerPullDialect });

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

interface DiscoveredContainer {
  readonly id: string;
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly state: string;
}

const discoverContainers = Effect.fn("DockerApi.discoverContainers")(function* (
  api: DockerApiClient,
  labelFilter: string | undefined,
  ctx: ProviderErrorContext,
) {
  const filters = labelFilter === undefined ? {} : { label: [labelFilter] };
  const params = new URLSearchParams({
    all: "true",
    filters: JSON.stringify(filters),
  });

  const response = yield* request(
    api,
    "list",
    {
      method: "GET",
      path: `/containers/json?${params}` as `/${string}`,
    },
    ctx,
  );

  if (response.status < 200 || response.status >= 300) {
    yield* Effect.fail(
      apiResponseFailure(ctx, "list", response, `Docker container list failed with HTTP ${response.status}.`),
    );
  }

  const body = yield* parseEngineJson(response, ctx, "list", {
    message: "Docker API returned malformed JSON.",
    details: redactDetails(response, redactorFor(ctx)),
  });
  const containers = Array.isArray(body) ? body : [];

  return containers
    .map((container: unknown): DiscoveredContainer | undefined => {
      if (typeof container !== "object" || container === null) return undefined;
      const obj = container as {
        Id?: unknown;
        Names?: unknown;
        Labels?: unknown;
        State?: unknown;
      };

      if (typeof obj.Id !== "string" || !Array.isArray(obj.Names)) return undefined;
      const name = obj.Names[0];
      if (typeof name !== "string") return undefined;

      const labels =
        typeof obj.Labels === "object" && obj.Labels !== null ? (obj.Labels as Record<string, unknown>) : {};

      // In /containers/json, State is a string like "running" or "exited"
      const state = typeof obj.State === "string" ? obj.State : "unknown";

      return {
        id: obj.Id,
        name: name.startsWith("/") ? name.slice(1) : name,
        labels: Object.fromEntries(
          Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        ),
        state,
      };
    })
    .filter((container): container is DiscoveredContainer => container !== undefined);
});

const makeUnavailable = (operation: string) => notImplementedError(PROVIDER_ID, operation);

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
      unavailable(
        "select",
        "provider-docker construction requires the resolved host platform.",
        undefined,
        undefined,
        undefined,
        diagnosticCtx,
      ),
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
  const DOCKER_CTX: ProviderErrorContext = {
    ...diagnosticCtx,
    unreachableRemediation: unreachableDockerRemediation(resolvedDockerHost, platform),
  };
  const dockerApi =
    options.dockerApi ??
    (options.dockerApiFactory === undefined
      ? dockerApiFor(endpoint.success, DOCKER_CTX, effectiveEnv)
      : options.dockerApiFactory(endpoint.success));
  const defaultFactoryConstruction =
    options.dockerApi === undefined && options.dockerApiFactory === undefined;
  const capabilities = inspectEngine(dockerApi, platform, resolvedDockerHost).pipe(
    Effect.catch((failure) =>
      defaultFactoryConstruction
        ? Effect.succeed({
            capabilities: dockerCapabilitiesForHost(platform, resolvedDockerHost),
            engineIdentity: undefined,
          })
        : Effect.fail(failure),
    ),
  );
  return Effect.gen(function* () {
    const { capabilities: baseCapabilities, engineIdentity } = yield* capabilities;
    const assembled = assembleContainerRuntimeProvider({
      providerId: ProviderId.make(PROVIDER_ID),
      providerName: "Docker",
      platform,
      ctx: DOCKER_CTX,
      api: dockerApi,
      capabilities: baseCapabilities,
      serviceLogSources: (supported, base) => supported && base.serviceLogSources,
      dialect: {
        lifecycle: dockerLifecycleDialect,
        pull: dockerPullDialect,
        wait: dockerWaitDialect,
        volumeCreationLabels,
        ensureImage: dockerEnsureImage(dockerApi, DOCKER_CTX),
        retryCreateOnMissingImage: true,
        startFailureRemediation: dockerStartFailureRemediation,
      },
      appliedState: {
        ...(options.appliedPlanState === undefined ? {} : { store: options.appliedPlanState }),
        ...(options.sanitizeAppliedPlan === undefined ? {} : { sanitize: options.sanitizeAppliedPlan }),
        load: loadAppliedPlanStrict,
        persist: persistAppliedPlan,
        remove: removeAppliedPlan,
        noPlanError: (_app, operation) => makeUnavailable(operation),
      },
      endpointNamespace: resolvedDockerHost,
      daemonUrl: resolvedDockerHost,
      ...(engineIdentity === undefined ? {} : { engineIdentity }),
      userDataRoot: options.userDataRoot,
      fileModeStagingRoot: options.fileModeStagingRoot,
      env: effectiveEnv,
      ...(options.eventService === undefined ? {} : { eventService: options.eventService }),
      ...(options.logFileAccess === undefined ? {} : { logFileAccess: options.logFileAccess }),
      ...(options.resolveContainerHelper === undefined
        ? {}
        : { resolveContainerHelper: options.resolveContainerHelper }),
      fallbackLogs: (target, logOptions) =>
        Stream.fromEffect(
          discoverContainers(dockerApi, APP_LABEL, DOCKER_CTX).pipe(
            Effect.flatMap((containers) => {
              const container = containers.find(
                (c) => c.labels[APP_LABEL] === target.app && c.labels[SERVICE_LABEL] === target.service,
              );
              if (container === undefined) {
                return Effect.fail(
                  unavailable(
                    "logs",
                    `Container for app ${target.app} service ${target.service} not found.`,
                    undefined,
                    undefined,
                    undefined,
                    DOCKER_CTX,
                  ),
                );
              }
              return Effect.succeed(container);
            }),
          ),
        ).pipe(
          Stream.flatMap((container) =>
            containerConsoleLogs(dockerApi, DOCKER_CTX, container.name, target.service, logOptions),
          ),
        ),
    });

    return {
      id: PROVIDER_ID,
      displayName: "Docker Runtime Provider",
      version: "0.0.0",
      platform,
      runtimeIdentity: resolvedDockerHost,
      ...(engineIdentity === undefined ? {} : { engineIdentity }),
      capabilities: assembled.capabilities,
      ...(agentSocketDelivery(platform, resolvedDockerHost) === "volume-relay"
        ? {
            openAgentSocketBridge: makeDockerDesktopAgentSocketBridge({
              api: dockerApi,
              hostGateway: "host.docker.internal",
              relayImage: AGENT_RELAY_IMAGE,
              env: effectiveEnv,
            }),
          }
        : {}),
      isAvailable: dockerApi.info.pipe(
        Effect.as(true),
        Effect.catch((error) =>
          isDockerApiVersionError(error) ? Effect.fail(error) : Effect.succeed(false),
        ),
      ),
      appliedPlans:
        options.appliedPlanState === undefined || options.appliedPlanStateDir === undefined
          ? Effect.succeed([])
          : listAppliedPlans(options.appliedPlanState, options.appliedPlanStateDir).pipe(
              Effect.map(({ plans }) => plans),
            ),
      setup: Effect.fn("RuntimeProvider.setup")(() => Effect.void),
      getStatus: dockerApi.info.pipe(Effect.as({ state: "running" as const, message: "ready" })),
      getVersions: dockerApi.info.pipe(
        Effect.map((info) => {
          const runtime =
            typeof info === "object" && info !== null ? Reflect.get(info, "ServerVersion") : undefined;
          return typeof runtime === "string" && runtime.length > 0
            ? { provider: "0.0.0", runtime }
            : { provider: "0.0.0" };
        }),
        Effect.catch(() => Effect.succeed({ provider: "0.0.0" })),
      ),
      ...assembled.operations,
      list: Effect.fn("RuntimeProvider.list")((filter) =>
        discoverContainers(dockerApi, APP_LABEL, DOCKER_CTX).pipe(
          Effect.flatMap((containers) =>
            Effect.forEach(
              containers.filter((container) => {
                const appId = container.labels[APP_LABEL];
                if (appId === undefined) return false;
                if (filter.app !== undefined && appId !== filter.app) return false;
                if (
                  filter.includeScratch !== true &&
                  filter.app === undefined &&
                  container.labels[SCRATCH_LABEL] === "TRUE"
                ) {
                  return false;
                }
                return true;
              }),
              (container) =>
                Effect.gen(function* () {
                  const appId = container.labels[APP_LABEL] ?? "";
                  const serviceName = container.labels[SERVICE_LABEL] ?? "";
                  // Address the container the list row is about, not its name: a reused name
                  // would attach another container's mount table to this row.
                  const inspectResponse = yield* request(
                    dockerApi,
                    "list",
                    {
                      method: "GET",
                      path: `/containers/${encodeURIComponent(container.id)}/json`,
                    },
                    DOCKER_CTX,
                  );

                  let publications: ServiceRuntimeInfo["publications"] = { status: "unknown" };
                  let mounts: ServiceRuntimeInfo["mounts"];
                  let stop: ServiceRuntimeInfo["stop"];
                  if (inspectResponse.status >= 200 && inspectResponse.status < 300) {
                    const inspected = yield* parseJson(inspectResponse, "list", DOCKER_CTX);
                    publications = publicationObservationFromInspect(inspected);
                    // The same inspection proves what the container still mounts, so a holder
                    // check does not have to fall back to the applied plan on this provider.
                    mounts = mountObservationFromInspect(inspected);
                    stop = stopObservationFromInspect(inspected);
                  } else if (inspectResponse.status === 404) {
                    publications = { status: "missing" };
                  }

                  return {
                    app: AppId.make(appId),
                    ...(container.labels[APP_ROOT_LABEL] === undefined
                      ? {}
                      : { appRoot: AbsolutePath.make(container.labels[APP_ROOT_LABEL]) }),
                    service: ServiceName.make(serviceName),
                    providerId: ProviderId.make(PROVIDER_ID),
                    ...parkedRunObservation(runObservationFromListState(container.state), container.labels),
                    containerId: container.id,
                    nativeName: container.name,
                    labels: container.labels,
                    publications,
                    ...(mounts === undefined ? {} : { mounts }),
                    ...(stop === undefined ? {} : { stop }),
                  };
                }),
            ),
          ),
        ),
      ),
    } satisfies RuntimeProviderShape;
  });
};

export const layer = (options: ProviderLayerOptions = {}) =>
  Layer.effect(RuntimeProvider, makeRuntimeProvider(options));

export const layerDefault = layer();

export const manifest = Schema.decodeSync(PluginManifest)({
  name: PLUGIN_NAME,
  version: "0.0.0",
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
              identify: dockerEngineIdentity,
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
          const { paths, platform, env, resolveContainerHelper, sanitizeAppliedPlan, eventService } =
            yield* providerHostInputs;
          return yield* makeRuntimeProvider({
            platform,
            env,
            ...(eventService === undefined ? {} : { eventService }),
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
