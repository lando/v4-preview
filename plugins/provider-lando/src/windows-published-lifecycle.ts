import type { PodmanApiClient, ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { inspect as runtimeInspect } from "@lando/container-runtime/podman/inspect";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  type AppPlanBase,
  type ContainerBringDownReceipt,
  type HostPlatform,
  ProviderId,
  type ServiceName,
  hostPlatformFamily,
  landoServiceNetworkAttachments,
} from "@lando/sdk/schema";
import type { ProviderError, RuntimeProviderShape } from "@lando/sdk/services";
import { isNewerVersionStoreError, storeErrorRemediation } from "@lando/state-store";
import { Clock, Duration, Effect, Semaphore } from "effect";
import type { PodmanMachineRunner } from "./setup.ts";
import { windowsMachineNetworkPlan } from "./windows-machine-network.ts";
import {
  WINDOWS_COMPAT_NETWORK_LIST_PATH,
  makeWindowsPublishedRecovery,
  publishedFactsFromCompatResponses,
  supportsWindowsPublishedRecovery,
} from "./windows-publish-recovery.ts";

export interface WindowsPublishedLifecycleDeps {
  readonly providerId: ProviderId;
  readonly platform: HostPlatform;
  readonly shouldManageRuntime: boolean;
  readonly ctx: ProviderErrorContext;
  readonly podmanApi?: PodmanApiClient;
  readonly machineRunner?: PodmanMachineRunner;
  readonly appliedPlanState?: PluginStateStore;
}

export interface WindowsPublishedLifecycle {
  readonly withGlobalPublishedLifecycle: <A, E>(
    appId: string,
    operation: string,
    body: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ProviderUnavailableError>;
  readonly physicalNetworkPlan: (plan: AppPlanBase) => Effect.Effect<AppPlanBase, ProviderUnavailableError>;
  readonly reconcilePublishedServices: (
    physicalPlan: AppPlanBase,
    onlyService?: ServiceName,
  ) => Effect.Effect<void, ProviderError>;
  readonly occupiedPublishPorts?: RuntimeProviderShape["occupiedPublishPorts"];
  readonly matchingPublishPorts?: RuntimeProviderShape["matchingPublishPorts"];
  /** Drops the port receipt of each container a teardown removed. */
  readonly forgetRemovedServices: (
    appId: string,
    containers: ReadonlyArray<ContainerBringDownReceipt>,
  ) => Effect.Effect<void, ProviderUnavailableError>;
}

/** Shorter than recreating a machine takes, so a new machine is never read as the old one. */
const MACHINE_CREATED_TTL_MS = Duration.toMillis("15 seconds");

/**
 * One command maps many plans, and each needs the machine's creation time. Callers share one read at
 * a time and its value for a short while; a failed read is never kept.
 */
const sharedCreatedAt = <E>(read: Effect.Effect<string, E>): Effect.Effect<string, E> => {
  let known: { readonly createdAt: string; readonly readAt: number } | undefined;
  return Semaphore.makeUnsafe(1).withPermits(1)(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (known !== undefined && now - known.readAt < MACHINE_CREATED_TTL_MS) return known.createdAt;
      const createdAt = yield* read;
      known = { createdAt, readAt: now };
      return createdAt;
    }),
  );
};

export const makeWindowsPublishedLifecycle = (
  deps: WindowsPublishedLifecycleDeps,
): WindowsPublishedLifecycle => {
  const { providerId, platform, shouldManageRuntime, ctx, podmanApi, machineRunner, appliedPlanState } = deps;
  const family = hostPlatformFamily(platform);
  const apiOptions = podmanApi === undefined ? {} : { api: podmanApi };
  const machineCreated =
    machineRunner?.createdAt === undefined ? undefined : sharedCreatedAt(machineRunner.createdAt);

  const withWindowsPublishedLifecycle = <A, E>(
    operation: string,
    body: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | ProviderUnavailableError> => {
    if (!shouldManageRuntime || family !== "win32") return body;
    if (appliedPlanState === undefined)
      return Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation,
          message: "The managed Windows published-service lifecycle lock is unavailable.",
          remediation: "Restore Lando's private plugin state store before changing global services.",
        }),
      );
    return appliedPlanState
      .withLock("windows-published-lifecycle", body, {
        wait: "operation",
        resource: "Windows port publishing",
      })
      .pipe(
        Effect.catchTag("StateStoreError", (cause) =>
          Effect.fail(
            new ProviderUnavailableError({
              providerId,
              operation,
              message: isNewerVersionStoreError(cause)
                ? cause.message
                : "Could not complete the managed Windows published-service operation under its lifecycle lock.",
              remediation: storeErrorRemediation(
                cause,
                "Wait for the other global service operation to finish, then retry. If the wait persists, inspect the managed Podman machine and global services.",
              ),
              cause,
            }),
          ),
        ),
      );
  };

  const withGlobalPublishedLifecycle = <A, E>(
    appId: string,
    operation: string,
    body: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | ProviderUnavailableError> =>
    appId === "global" ? withWindowsPublishedLifecycle(operation, body) : body;

  const physicalNetworkPlan = (plan: AppPlanBase): Effect.Effect<AppPlanBase, ProviderUnavailableError> => {
    if (!shouldManageRuntime || family !== "win32") return Effect.succeed(plan);
    if (machineCreated === undefined) {
      return Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation: "network",
          message: "The managed Windows Podman machine has no verifiable generation.",
          remediation: "Run `lando setup` and check `podman machine inspect lando` before starting an app.",
        }),
      );
    }
    return machineCreated.pipe(
      Effect.flatMap((createdAt) =>
        Effect.try({
          try: () => windowsMachineNetworkPlan(plan, createdAt),
          catch: (cause) =>
            new ProviderUnavailableError({
              providerId,
              operation: "network",
              message: "The app plan refers to a different Windows Podman machine generation.",
              remediation: "Replan the app with the current Lando-managed Podman machine and retry.",
              cause,
            }),
        }),
      ),
    );
  };

  const recoveryRequest = podmanApi?.request;
  const recoverySnapshot = machineRunner?.publishedRuleSnapshot;
  const recoveryHostOwners = machineRunner?.hostPortOwners;
  const recoveryDeleteRule = machineRunner?.deletePublishedRule;
  const publishedRecovery =
    shouldManageRuntime &&
    family === "win32" &&
    recoveryRequest !== undefined &&
    machineCreated !== undefined &&
    recoverySnapshot !== undefined &&
    recoveryHostOwners !== undefined &&
    recoveryDeleteRule !== undefined &&
    appliedPlanState !== undefined
      ? makeWindowsPublishedRecovery({
          stateStore: appliedPlanState,
          machineCreated,
          guestSnapshot: recoverySnapshot.pipe(
            Effect.flatMap((snapshot) =>
              snapshot === undefined
                ? Effect.fail(new Error("The managed machine is not WSL."))
                : Effect.succeed(snapshot),
            ),
          ),
          hostPortOwners: recoveryHostOwners,
          deleteRule: recoveryDeleteRule,
          facts: Effect.fn("ProviderLando.publishedPortFacts")(function* (containerId) {
            const request = recoveryRequest;
            const containerResponse = yield* request({
              method: "GET",
              path: `/containers/${encodeURIComponent(containerId)}/json`,
            });
            if (containerResponse.status < 200 || containerResponse.status >= 300)
              return yield* Effect.fail(new Error("Published container inspect failed."));
            const container = yield* Effect.try({
              try: (): unknown => JSON.parse(containerResponse.body),
              catch: (cause) => cause,
            });
            const networks = (container as { NetworkSettings?: { Networks?: Record<string, unknown> } })
              .NetworkSettings?.Networks;
            const [networkName] = networks === undefined ? [] : Object.keys(networks);
            if (networkName === undefined)
              return yield* Effect.fail(new Error("Published network is missing."));
            const [networkResponse, allNetworksResponse, createdAt, guest] = yield* Effect.all([
              request({ method: "GET", path: `/networks/${encodeURIComponent(networkName)}` }),
              request({ method: "GET", path: WINDOWS_COMPAT_NETWORK_LIST_PATH }),
              machineCreated,
              recoverySnapshot,
            ]);
            if (
              networkResponse.status < 200 ||
              networkResponse.status >= 300 ||
              allNetworksResponse.status < 200 ||
              allNetworksResponse.status >= 300 ||
              guest === undefined
            )
              return yield* Effect.fail(new Error("Published network ownership metadata is unavailable."));
            return yield* Effect.try({
              try: () =>
                publishedFactsFromCompatResponses({
                  containerBody: containerResponse.body,
                  networkBody: networkResponse.body,
                  networkListBody: allNetworksResponse.body,
                  machineCreated: createdAt,
                  kernelBootId: guest.kernelBootId,
                }),
              catch: (cause) =>
                new ProviderUnavailableError({
                  providerId: ctx.providerId,
                  operation: "publishedPortFacts",
                  message: "Podman returned invalid published-port ownership metadata.",
                  remediation: "Inspect the Lando-owned published container and retry.",
                  cause,
                }),
            });
          }),
        })
      : undefined;

  const reconcilePublishedServices = Effect.fn("ProviderLando.reconcilePublishedServices")(function* (
    physicalPlan: AppPlanBase,
    onlyService?: ServiceName,
  ): Effect.fn.Return<void, ProviderError> {
    if (publishedRecovery === undefined || recoverySnapshot === undefined) return;
    const snapshot = yield* recoverySnapshot;
    if (snapshot === undefined) return;
    for (const service of Object.values(physicalPlan.services)) {
      if (onlyService !== undefined && service.name !== onlyService) continue;
      if (
        !supportsWindowsPublishedRecovery({
          networking: physicalPlan.networking,
          attachments: landoServiceNetworkAttachments(physicalPlan, service),
          endpoints: service.endpoints,
        })
      )
        continue;
      const inspected = yield* runtimeInspect(
        physicalPlan,
        { app: physicalPlan.id, service: service.name },
        { ...apiOptions, ctx },
      );
      if (inspected.containerId === undefined) {
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId: ctx.providerId,
            operation: "reconcilePublishedPorts",
            message: "The running published container has no provider identity.",
            remediation: "Retry after inspecting the Lando-owned Podman container.",
          }),
        );
      }
      yield* publishedRecovery.reconcileAndRecord(inspected.containerId);
    }
  });

  /** Only the global app publishes this way, so only its containers leave receipts. */
  const forgetRemovedServices = (
    appId: string,
    containers: ReadonlyArray<ContainerBringDownReceipt>,
  ): Effect.Effect<void, ProviderUnavailableError> =>
    publishedRecovery === undefined || appId !== "global"
      ? Effect.void
      : Effect.forEach(
          containers,
          ({ action, containerId, service }) =>
            action === "removed" && containerId !== undefined
              ? publishedRecovery.forgetRemoved(appId, service, containerId)
              : Effect.void,
          { discard: true },
        );

  const occupiedPublishPorts =
    shouldManageRuntime && family === "win32" ? machineRunner?.occupiedPublishPorts : undefined;
  const matchingMachinePorts = machineRunner?.matchingPublishPorts;
  const apiRequest = podmanApi?.request;

  const legacyMatchingPublishPorts = Effect.fnUntraced(function* (
    containerId: string,
    ports: ReadonlyArray<number>,
  ) {
    if (apiRequest === undefined || matchingMachinePorts === undefined) return [];
    const response = yield* apiRequest({
      method: "GET",
      path: `/containers/${encodeURIComponent(containerId)}/json`,
    });
    if (response.status < 200 || response.status >= 300) return [];
    const inspected: unknown = yield* Effect.try({
      try: () => JSON.parse(response.body),
      catch: (cause) =>
        new ProviderUnavailableError({
          providerId: ProviderId.make("lando"),
          operation: "matchingPublishPorts",
          message: "Podman returned invalid container network metadata.",
          cause,
          remediation:
            "Install or start the `lando` provider and confirm it can perform `matchingPublishPorts`.",
        }),
    });
    if (
      typeof inspected !== "object" ||
      inspected === null ||
      !("Id" in inspected) ||
      inspected.Id !== containerId ||
      !("NetworkSettings" in inspected) ||
      typeof inspected.NetworkSettings !== "object" ||
      inspected.NetworkSettings === null ||
      !("Networks" in inspected.NetworkSettings) ||
      typeof inspected.NetworkSettings.Networks !== "object" ||
      inspected.NetworkSettings.Networks === null
    )
      return [];
    const addresses = Object.values(inspected.NetworkSettings.Networks).flatMap((network) =>
      typeof network === "object" &&
      network !== null &&
      "IPAddress" in network &&
      typeof network.IPAddress === "string"
        ? [network.IPAddress]
        : [],
    );
    return yield* matchingMachinePorts(ports, addresses);
  });

  const matchingPublishPorts =
    shouldManageRuntime &&
    family === "win32" &&
    matchingMachinePorts !== undefined &&
    apiRequest !== undefined
      ? (containerId: string, ports: ReadonlyArray<number>) =>
          withWindowsPublishedLifecycle(
            "matchingPublishPorts",
            Effect.gen(function* () {
              const snapshot = recoverySnapshot === undefined ? undefined : yield* recoverySnapshot;
              return publishedRecovery !== undefined && snapshot !== undefined
                ? yield* publishedRecovery.matchingPorts(containerId, ports)
                : yield* legacyMatchingPublishPorts(containerId, ports);
            }),
          )
      : undefined;

  return {
    withGlobalPublishedLifecycle,
    physicalNetworkPlan,
    forgetRemovedServices,
    reconcilePublishedServices,
    ...(occupiedPublishPorts === undefined ? {} : { occupiedPublishPorts }),
    ...(matchingPublishPorts === undefined ? {} : { matchingPublishPorts }),
  };
};
