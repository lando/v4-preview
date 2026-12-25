import { dirname, join } from "node:path";
import { helperBindCoveredBy } from "@lando/container-runtime/container-helper";
import { makeLandoPaths } from "@lando/paths";
import type { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { type ContainerHelperUnavailableError, HostProxyTransportUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppPlanBase,
  type AppRef,
  type HostPlatform,
  type ProviderCapabilities,
  type ServicePlan,
  duplicateMountTarget,
  orderMounts,
} from "@lando/sdk/schema";
import { EventService, PathsService, type RootOverrides, type ShellRunner } from "@lando/sdk/services";
import { makeTaskTree, runWithTaskTree } from "@lando/sdk/task-progress";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, type Scope } from "effect";
import { locateContainerHelper, resolveContainerHelper } from "../composition.ts";
import {
  HOST_PROXY_SOCKET_NAME,
  hostProxyContainerDirectory,
  recordedHostProxyGeneration,
} from "../subsystems/host-proxy/run-directory.ts";
import {
  type HostProxyRunLandoSession,
  cleanupHostProxyRunLandoState,
  hostProxyRunLandoFeature,
  isHostProxyRunLandoEnvName,
} from "../subsystems/host-proxy/transport.ts";
import {
  HOST_PROXY_COMMAND_TARGETS,
  HOST_PROXY_CONTAINER_BRIDGE_SOCKET,
  HOST_PROXY_MOUNT_TARGETS,
  type HostProxyRunLandoFeatureSession,
} from "../subsystems/host-proxy/transport-feature.ts";
import type { HostProxyShimTarget } from "../subsystems/host-proxy/transport-shim.ts";
import {
  hostProxyEligibleServices,
  serviceHasHostProxyFeature,
  startDetachedHostProxyWorker,
} from "../subsystems/host-proxy/worker.ts";
import { readWorkerRecord } from "../subsystems/host-proxy/worker-state-file.ts";
import { type PublishSession, withRetainedSession } from "./retained-session.ts";
import { startHostProxyTreeId } from "./start-progress.ts";

const HOST_PROXY_CONTAINER_TARGET_CAPABILITY = "ProviderCapabilities.hostProxy.containerTargets";
const HOST_PROXY_HOST_GATEWAY_CAPABILITY = "ProviderCapabilities.hostProxy.tcpHostGateway";

const targetKey = (target: HostProxyShimTarget): string => `${target.os}-${target.arch}`;

const helperUnavailable = (error: ContainerHelperUnavailableError): HostProxyTransportUnavailableError =>
  new HostProxyTransportUnavailableError({
    message: error.message,
    socketPath: `container-helper:${targetKey(error.target)}`,
    remediation: error.remediation,
  });

const hostProxyShimTargetFor = (
  capabilities: ProviderCapabilities,
): Effect.Effect<HostProxyShimTarget, HostProxyTransportUnavailableError> => {
  const providerTargets = capabilities.hostProxy?.containerTargets ?? [];
  const [target, ...remainingTargets] = providerTargets;
  if (target === undefined) {
    return Effect.fail(
      new HostProxyTransportUnavailableError({
        message: "Host-proxy requires a provider-declared eligible Linux container target.",
        socketPath: HOST_PROXY_CONTAINER_TARGET_CAPABILITY,
        remediation: "Select a provider that advertises one Linux x64 or arm64 host-proxy container target.",
      }),
    );
  }
  const selectedTargetKey = targetKey(target);
  if (remainingTargets.some((candidate) => targetKey(candidate) !== selectedTargetKey)) {
    return Effect.fail(
      new HostProxyTransportUnavailableError({
        message: "Provider declared conflicting host-proxy container targets.",
        socketPath: HOST_PROXY_CONTAINER_TARGET_CAPABILITY,
        remediation: "Select a provider that advertises exactly one host-proxy Linux container target.",
      }),
    );
  }
  return Effect.succeed(target);
};

export const withHostProxyRunLando = Effect.fnUntraced(function* <P extends AppPlanBase>(
  plan: P,
  session: HostProxyRunLandoFeatureSession,
): Effect.fn.Return<P, HostProxyTransportUnavailableError> {
  const feature = hostProxyRunLandoFeature(session);
  const services: AppPlanBase["services"] = Object.fromEntries(
    Object.values(plan.services).map((service) => {
      if (!serviceHasHostProxyFeature(service)) return [service.name, service];
      const environment = Object.entries(service.environment).filter(
        ([name]) => !isHostProxyRunLandoEnvName(name),
      );
      const mounts: Array<ServicePlan["mounts"][number]> = [...service.mounts];
      const extensions = { ...service.extensions };
      feature.apply({
        addEnv: (name, value) => {
          environment.push([name, value]);
        },
        addMount: (mount) => {
          // A mount above a command target owns that directory; the start warning names the skipped commands.
          if (
            HOST_PROXY_COMMAND_TARGETS.includes(mount.target) &&
            helperBindCoveredBy(service.mounts, mount.target) !== undefined
          )
            return;
          mounts.push(mount);
        },
        addExtension: (name, value) => {
          extensions[name] = value;
        },
      });
      return [
        service.name,
        { ...service, environment: Object.fromEntries(environment), mounts: orderMounts(mounts), extensions },
      ];
    }),
  );
  for (const service of Object.values(services)) {
    const duplicate = duplicateMountTarget(service.mounts);
    if (duplicate !== undefined)
      return yield* Effect.fail(
        new HostProxyTransportUnavailableError({
          message: `Host-proxy mount target ${duplicate} collides with a planned mount on ${service.name}.`,
          socketPath: duplicate,
          remediation: "Remove the conflicting mount or disable the host-proxy feature for this service.",
        }),
      );
  }
  return { ...plan, services };
});

const validateHostProxyTransportCapability = (
  platform: HostPlatform,
  capabilities: ProviderCapabilities,
): Effect.Effect<string | undefined, HostProxyTransportUnavailableError> => {
  if (platform !== "win32") return Effect.succeed(undefined);
  const hostGatewayName = capabilities.hostProxy?.tcpHostGateway;
  if (hostGatewayName !== undefined) return Effect.succeed(hostGatewayName);
  return Effect.fail(
    new HostProxyTransportUnavailableError({
      message: "Provider cannot realize the host-proxy TCP host-gateway transport for Linux containers.",
      socketPath: HOST_PROXY_HOST_GATEWAY_CAPABILITY,
      remediation: "Select a Windows provider that advertises host-proxy TCP host-gateway support.",
    }),
  );
};

export const validateHostProxyOverlay = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  capabilities: ProviderCapabilities,
  platform: HostPlatform,
) {
  if (
    capabilities.hostReachability === "none" ||
    hostProxyEligibleServices(plan).length === 0 ||
    (capabilities.hostProxy?.containerTargets.length ?? 0) === 0
  )
    return;
  yield* hostProxyShimTargetFor(capabilities);
  yield* validateHostProxyTransportCapability(platform, capabilities);
  for (const service of Object.values(plan.services)) {
    const duplicate =
      duplicateMountTarget(orderMounts(service.mounts)) ??
      (serviceHasHostProxyFeature(service)
        ? // Only a provider-machine bridge mounts its socket; withHostProxyRunLando refuses that collision.
          service.mounts.find(
            (mount) =>
              HOST_PROXY_MOUNT_TARGETS.has(mount.target) &&
              mount.target !== HOST_PROXY_CONTAINER_BRIDGE_SOCKET,
          )?.target
        : undefined);
    if (duplicate !== undefined)
      return yield* Effect.fail(
        new HostProxyTransportUnavailableError({
          message: `Host-proxy mount target ${duplicate} collides with a planned mount on ${service.name}.`,
          socketPath: duplicate,
          remediation: "Remove the conflicting mount or disable the host-proxy feature for this service.",
        }),
      );
  }
});

const hostProxyWorkerNeeded = (plan: AppPlanBase, capabilities: ProviderCapabilities): boolean =>
  capabilities.hostReachability !== "none" &&
  hostProxyEligibleServices(plan).length > 0 &&
  (capabilities.hostProxy?.containerTargets.length ?? 0) > 0;

export const startHostProxyRunLandoSession = Effect.fnUntraced(function* (
  plan: AppPlan,
  app: AppRef,
  capabilities: ProviderCapabilities,
  options: RootOverrides & {
    readonly transportPlatform?: HostPlatform;
    readonly workerPlan?: AppPlanBase;
    readonly reusePolicy?: "exact" | "adopt";
    readonly managed?: { readonly scope: Scope.Scope };
  } = {},
) {
  yield* Effect.context<ShellRunner | EventService | RedactionService>();
  if (!hostProxyWorkerNeeded(plan, capabilities)) return undefined;
  const shimTarget = yield* hostProxyShimTargetFor(capabilities);
  const landoPaths = makeLandoPaths(options);
  const platform = landoPaths.platform;
  const hostGatewayName = yield* validateHostProxyTransportCapability(
    options.transportPlatform ?? platform,
    capabilities,
  );
  const events = yield* EventService;
  const privateFileAccess = yield* PrivateFileAccessService;
  return yield* runWithTaskTree(
    makeTaskTree(events, {
      parentId: startHostProxyTreeId(String(plan.id)),
      label: `Host proxy ${plan.name}`,
      children: [{ id: "session", label: "Start host-proxy session" }],
      prefixChildIds: true,
    }),
    (tree) =>
      Effect.gen(function* () {
        yield* tree.startTask("session");
        const helper = yield* resolveContainerHelper(shimTarget, {
          cacheRoot: landoPaths.toolDownloadsDir("container-helper"),
        }).pipe(mapFailures(helperUnavailable));
        return yield* withRetainedSession(
          (publish: PublishSession<HostProxyRunLandoSession & { readonly reused?: boolean }>) =>
            startDetachedHostProxyWorker({
              publish,
              app,
              plan: options.workerPlan ?? plan,
              reusePolicy: options.reusePolicy ?? "exact",
              paths: { ...landoPaths.roots, platform },
              shimArtifactPath: helper.path,
              shimDigest: helper.digest,
              shimTarget,
              privateFileAccess,
              ...(hostGatewayName === undefined ? {} : { hostGatewayName }),
            }),
          (session) =>
            tree
              .completeTask(
                "session",
                session.reused ? "Host-proxy session reused" : "Host-proxy session ready",
              )
              // The worker installs this helper as the shim; its digest is part of the container contract.
              .pipe(Effect.as({ ...session, shimDigest: helper.digest })),
          {
            close: (session) => Effect.promise(() => session.close()),
            ...(options.managed === undefined ? {} : { scope: options.managed.scope }),
          },
        );
      }),
    {
      success: () => `${plan.name} host-proxy ready`,
      failure: `${plan.name} host-proxy failed`,
      interrupt: `${plan.name} host-proxy interrupted`,
    },
  );
});

export const withStartedHostProxy = Effect.fnUntraced(function* <A, E, R>(
  plan: AppPlan,
  app: AppRef,
  capabilities: ProviderCapabilities,
  options: {
    readonly platform?: HostPlatform;
    readonly managed?: { readonly scope: Scope.Scope };
    readonly workerPlan?: AppPlanBase;
    readonly reusePolicy?: "exact" | "adopt";
    readonly use: (plan: AppPlan) => Effect.Effect<A, E, R>;
  },
): Effect.fn.Return<
  A,
  E | HostProxyTransportUnavailableError,
  R | ShellRunner | EventService | RedactionService | PathsService | PrivateFileAccessService
> {
  const paths = yield* PathsService;
  const session = yield* startHostProxyRunLandoSession(plan, app, capabilities, {
    ...paths.roots,
    platform: paths.platform,
    transportPlatform: options.platform ?? paths.platform,
    workerPlan: options.workerPlan ?? plan,
    reusePolicy: options.reusePolicy ?? "exact",
    ...(options.managed === undefined ? {} : { managed: options.managed }),
  });
  return yield* options.use(session === undefined ? plan : yield* withHostProxyRunLando(plan, session));
});

/**
 * The plan with the host-proxy contract its next session gives, read from the recorded one, or
 * `undefined` when only a session can tell. A local socket keeps its contract across sessions; a
 * bridged socket and a TCP port belong to one session.
 */
export const projectHostProxyOverlay = Effect.fnUntraced(function* <P extends AppPlanBase>(
  plan: P,
  app: AppRef,
  capabilities: ProviderCapabilities,
) {
  if (!hostProxyWorkerNeeded(plan, capabilities)) return plan;
  const paths = yield* PathsService;
  const recorded = Effect.gen(function* () {
    const roots = { ...paths.roots, platform: paths.platform };
    const record = yield* readWorkerRecord(app, roots);
    if (record === undefined || record.transport !== "unix-socket" || record.url !== undefined)
      return undefined;
    const runDir = dirname(record.shimPath);
    if (record.socketPath !== join(hostProxyContainerDirectory(runDir), HOST_PROXY_SOCKET_NAME))
      return undefined;
    const containerGeneration = yield* Effect.tryPromise(() => recordedHostProxyGeneration(runDir));
    if (containerGeneration === undefined) return undefined;
    const helper = yield* locateContainerHelper(yield* hostProxyShimTargetFor(capabilities), {
      cacheRoot: makeLandoPaths(roots).toolDownloadsDir("container-helper"),
    });
    return yield* withHostProxyRunLando(plan, {
      ...record,
      shimDigest: helper.digest,
      containerGeneration,
    });
  });
  return yield* Effect.orElseSucceed(recorded, () => undefined);
});

/**
 * Ends the recorded host-proxy worker when the plan no longer needs one: `retire` when the desired
 * plan dropped host-proxy, `stop` when a selected stop left no running service using it.
 */
export const retireUnusedHostProxyWorker = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  app: AppRef,
  capabilities: ProviderCapabilities,
  intent: "stop" | "retire",
) {
  if (app.kind === "global" || plan.id === "global" || hostProxyWorkerNeeded(plan, capabilities)) return;
  const paths = yield* PathsService;
  yield* cleanupHostProxyRunLandoState(app, { ...paths.roots, platform: paths.platform }, intent);
});
