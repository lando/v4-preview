import { adoptionReceiptsFromSummary, dataRootRefusal } from "@lando/container-runtime/native-ownership";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import {
  AppPlacementError,
  GlobalAppError,
  GlobalAutoStartError,
  GlobalServiceMissingError,
  ServiceNotReadyError,
  type StateStoreError,
} from "@lando/sdk/errors";
import { PostGlobalStartEvent, PreGlobalStartEvent } from "@lando/sdk/events";
import {
  type AppPlan,
  type AppPlanBase,
  type AppRef,
  LANDO_DATA_ROOT_LABEL,
  type NetworkingPlan,
  type RouterConfig,
  type ServicePlan,
  type StartedService,
  isActiveRunStatus,
  landoNativeAppSlug,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  type AppPlanner,
  BuildOrchestrator,
  type EnvironmentValueResolver,
  EventService,
  type FileSystem,
  type GlobalAppService,
  type PluginRegistry,
  RouterService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
  StateStore,
} from "@lando/sdk/services";
import { DateTime, Effect, Exit, Option } from "effect";

import { resolveProxyDefaultDomain } from "../config/proxy-default-domain.ts";
import { resolveRouterConfigForApp, routerEnabled } from "../config/router-config.ts";
import {
  type GlobalResolution,
  installAndLoadGlobalPlan,
  readGlobalPolicy,
  readGlobalResolution,
} from "../global-app/catalog.ts";
import {
  type GlobalMutationServices,
  globalCreateProviderId,
  resolveGlobalPlacement,
  withGlobalMutation,
} from "../global-app/placement.ts";
import { requireSelectableRouter } from "../global-app/routing.ts";
import { applyActivation } from "../lifecycle/activation-apply.ts";
import { mapFailureErrors } from "../lifecycle/failure-compensation.ts";
import { prepareServiceCertificates } from "../lifecycle/service-certificates.ts";
import { adoptPlanDataRoot } from "../lifecycle/volume-coordination.ts";
import { makeRouteAccumulator } from "../planner/route-identity.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { prepareProvider } from "../providers/prepared.ts";
import { withBuildProvider } from "../services/build-orchestrator.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { interruptOnAbort } from "../subsystems/healthcheck/attempt.ts";
import { prepareDebuggerOverlay, projectDebuggerOverlay } from "../subsystems/start-overlay-registry.ts";
import { collectPlanConnections, startedServices } from "./connection-collector.ts";
import { withOrdinaryMounts } from "./file-sync-plan.ts";
import { waitForServiceReadiness } from "./service-readiness.ts";
import { publishStartWarnings } from "./start-warnings.ts";

const now = () => DateTime.nowUnsafe();
const globalAppRef = (plan: Pick<AppPlanBase, "id" | "root">): AppRef => ({
  kind: "global",
  id: plan.id,
  root: plan.root,
});

export interface EnsureGlobalServicesOptions {
  readonly services: ReadonlyArray<string>;
  readonly signal?: AbortSignal;
}
export type EnsureGlobalStartedService = StartedService;
export interface EnsureGlobalServicesResult {
  readonly app: string;
  readonly servicesStarted: ReadonlyArray<EnsureGlobalStartedService>;
  readonly credentialChanges?: NonNullable<
    Effect.Success<ReturnType<typeof applyActivation>>["credentialChanges"]
  >;
}
export type EnsureGlobalServicesServices =
  | GlobalMutationServices
  | StateStore
  | EnvironmentValueResolver
  | AppPlanner
  | BuildOrchestrator
  | EventService
  | FileSystem
  | GlobalAppService
  | PluginRegistry
  | RuntimeProviderRegistry;

export const requiredGlobalServicesForPlan = (plan: Pick<AppPlanBase, "requires">): ReadonlyArray<string> =>
  plan.requires?.globalServices ?? [];

export const includeAvailableDependencies = (
  requested: Iterable<string>,
  services: ReadonlyArray<{
    readonly name: unknown;
    readonly dependsOn: ReadonlyArray<{ readonly service: unknown }>;
  }>,
): Set<string> => {
  const byName = new Map(services.map((s) => [String(s.name), s]));
  const selected = new Set(requested);
  for (const name of selected) {
    for (const dep of byName.get(name)?.dependsOn ?? []) {
      const depName = String(dep.service);
      if (byName.has(depName)) selected.add(depName);
    }
  }
  return selected;
};

/** Validate applied placement/ownership and prepare the provider before mutating global services. */
export const prepareGlobalApply = Effect.fn("GlobalApp.prepareApply")(function* (
  desired: AppPlanBase,
  selectedProvider: RuntimeProviderShape,
) {
  yield* (yield* RuntimeProviderRegistry).readAppliedPlanStrict(desired);
  const { plan: placed } = yield* resolveGlobalPlacement();
  yield* requireOwningEngine(selectedProvider, "global", [placed]);
  const renamed = placed !== undefined && landoNativeAppSlug(placed) !== landoNativeAppSlug(desired);
  const placedDataRoot = placed?.identity?.dataRoot;
  const dataRootMoved = placedDataRoot !== undefined && placedDataRoot !== desired.identity?.dataRoot;
  if (
    placed !== undefined &&
    (placed.provider !== desired.provider || placed.root !== desired.root || dataRootMoved)
  ) {
    return yield* Effect.fail(
      new GlobalAppError({
        operation: "start",
        ...(dataRootMoved
          ? dataRootRefusal({
              kind: "global app",
              nativeName: placed.id,
              labels: { [LANDO_DATA_ROOT_LABEL]: placedDataRoot },
            })
          : {
              message: `Global services have conflicting applied placement at ${placed.root} on ${placed.provider}.`,
              remediation: "Resolve the recorded global app placement before starting services.",
            }),
      }),
    );
  }
  return {
    prior: renamed ? undefined : placed,
    provider: yield* prepareProvider(selectedProvider),
    replacement: renamed ? placed : undefined,
    strictPlan: placed,
  };
});

/** Retire an old slug realization before applying a replacement, keeping its data volumes intact. */
export const retireGlobalReplacement = Effect.fn("GlobalApp.retireReplacement")(function* (
  provider: RuntimeProviderShape,
  prior: AppPlanBase,
  next: AppPlanBase,
) {
  const nextStores = new Set(next.stores.map(({ name }) => name));
  const retained = prior.stores.filter(({ name, kind }) => kind === "data" && !nextStores.has(name));
  const dataRoot = next.identity?.dataRoot;
  const adopting =
    prior.identity?.dataRoot === undefined && dataRoot !== undefined && provider.adoptDataRoot !== undefined;
  const retirement = adopting ? { ...prior, identity: { ...planAppIdentity(prior), dataRoot } } : prior;
  if (adopting) yield* adoptPlanDataRoot(provider, retirement, yield* StateStore);
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  const receipts =
    adopting && Option.isSome(registry)
      ? adoptionReceiptsFromSummary(
          yield* registry.value.resourceOwnership?.(prior.provider, prior.root) ?? Effect.succeed(undefined),
        )
      : [];
  if (retained.length > 0) {
    const verified = retained.filter(({ name }) =>
      receipts.some((r) => r.kind === "volume" && r.nativeName === name && r.dataRoot === dataRoot),
    );
    const verifiedNames = verified.map(({ name }) => name);
    const unverifiedNames = retained.filter((s) => !verified.includes(s)).map(({ name }) => name);
    yield* publishCommandWarnings([
      {
        code: "LANDO_GLOBAL_VOLUMES_RETAINED",
        message: [
          "Persisted global mounts changed; replacement stores do not inherit their data.",
          ...(verifiedNames.length === 0 ? [] : [`Retained volumes: ${verifiedNames.join(", ")}.`]),
          ...(unverifiedNames.length === 0
            ? []
            : [
                `Retained without verified ownership: ${unverifiedNames.join(", ")}. Lando will not automatically delete them.`,
              ]),
        ].join(" "),
        ...(verifiedNames.length === 0
          ? {}
          : {
              remediation:
                "If you want the global app's containers, networks, and global service- and app-scoped data volumes destroyed, run `lando global:destroy --volumes`.",
            }),
        context: { retained: verifiedNames.join(","), unverified: unverifiedNames.join(",") },
      },
    ]);
  }
  yield* provider.bringDown(
    { app: retirement.id, plan: retirement },
    { containers: "remove", volumes: false, removeState: true },
  );
});

const mergeAliases = <T>(
  current: Readonly<Record<string, T>>,
  previous: Readonly<Record<string, T>>,
  retained: ReadonlySet<string>,
) =>
  Object.fromEntries([
    ...Object.entries(current).filter(([id]) => !retained.has(id)),
    ...Object.entries(previous).filter(([id]) => retained.has(id)),
  ]);

const mergeNetworking = (
  desired: NetworkingPlan | undefined,
  prior: NetworkingPlan | undefined,
  retained: ReadonlySet<string>,
): NetworkingPlan | undefined => {
  if (retained.size === 0 || prior === undefined) return desired;
  if (desired === undefined) return prior;
  const authored = new Map((desired.authoredNetworks ?? []).map((n) => [n.name, n]));
  for (const net of prior.authoredNetworks ?? []) {
    const members = Object.fromEntries(Object.entries(net.members).filter(([id]) => retained.has(id)));
    if (Object.keys(members).length === 0) continue;
    const existing = authored.get(net.name);
    authored.set(net.name, { ...(existing ?? net), members: { ...existing?.members, ...members } });
  }
  return {
    perAppBridge:
      desired.perAppBridge === null
        ? null
        : {
            ...desired.perAppBridge,
            aliases: mergeAliases(
              desired.perAppBridge.aliases ?? {},
              prior.perAppBridge?.aliases ?? {},
              retained,
            ),
          },
    ...(desired.sharedNetworkMembership === undefined
      ? {}
      : {
          sharedNetworkMembership: {
            ...desired.sharedNetworkMembership,
            aliases: mergeAliases(
              desired.sharedNetworkMembership.aliases,
              prior.sharedNetworkMembership?.aliases ?? {},
              retained,
            ),
          },
        }),
    authoredNetworks: [...authored.values()].filter((n) => Object.keys(n.members).length > 0),
  };
};

export const capturePolicyRevisionGuard = Effect.fn("GlobalApp.capturePolicyRevision")(function* () {
  const stateStore = yield* StateStore;
  const initial = (yield* readGlobalPolicy()).revision;
  return Effect.gen(function* () {
    const current = (yield* readGlobalPolicy()).revision;
    if (current !== initial) {
      return yield* Effect.fail(
        new GlobalAppError({
          operation: "startup-admission",
          message: `Global service policy changed during startup (expected revision ${initial}, found ${current}).`,
          remediation: "Retry the command so it plans against the updated global policy.",
        }),
      );
    }
  }).pipe(Effect.provideService(StateStore, stateStore));
});

const globalNetworkingSignature = (plan: AppPlanBase): string =>
  JSON.stringify({
    bridge: plan.networking?.perAppBridge?.name,
    shared: plan.networking?.sharedNetworkMembership?.name,
    authored: (plan.networking?.authoredNetworks ?? [])
      .map((n) => `${n.name}:${n.driver ?? ""}:${n.external ? "1" : "0"}`)
      .sort(),
  });

const chainBindings = (ids: ReadonlyArray<string>): Array<readonly [string, string]> => {
  const pairs: Array<readonly [string, string]> = [];
  for (let i = 1; i < ids.length; i++) {
    const prev = ids[i - 1];
    const curr = ids[i];
    if (prev !== undefined && curr !== undefined) pairs.push([prev, curr]);
  }
  return pairs;
};

const changedNetworkBindings = (
  prior: AppPlanBase,
  desired: AppPlanBase,
  selected: ReadonlySet<string>,
): Array<readonly [string, string]> => {
  const bindings: Array<readonly [string, string]> = [];
  if (prior.networking?.perAppBridge?.name !== desired.networking?.perAppBridge?.name) {
    const aliasMembers = [
      ...new Set([
        ...Object.keys(prior.networking?.perAppBridge?.aliases ?? {}),
        ...Object.keys(desired.networking?.perAppBridge?.aliases ?? {}),
      ]),
    ].filter((id) => selected.has(id));
    const bridgeMembers = (aliasMembers.length > 0 ? aliasMembers : [...selected]).sort();
    bindings.push(...chainBindings(bridgeMembers));
  }
  if (prior.networking?.sharedNetworkMembership?.name !== desired.networking?.sharedNetworkMembership?.name) {
    const sharedMembers = [
      ...new Set([
        ...Object.keys(prior.networking?.sharedNetworkMembership?.aliases ?? {}),
        ...Object.keys(desired.networking?.sharedNetworkMembership?.aliases ?? {}),
      ]),
    ]
      .filter((id) => selected.has(id))
      .sort();
    bindings.push(...chainBindings(sharedMembers));
  }
  const priorAuthored = new Map(
    (prior.networking?.authoredNetworks ?? []).map((n) => [
      n.name,
      `${n.driver ?? ""}:${n.external ? "1" : "0"}`,
    ]),
  );
  const desiredAuthored = new Map((desired.networking?.authoredNetworks ?? []).map((n) => [n.name, n]));
  const allAuthoredNames = new Set([...priorAuthored.keys(), ...desiredAuthored.keys()]);
  for (const name of allAuthoredNames) {
    const next = desiredAuthored.get(name);
    const nextSig = next === undefined ? undefined : `${next.driver ?? ""}:${next.external ? "1" : "0"}`;
    if (priorAuthored.get(name) === nextSig) continue;
    const priorNet = (prior.networking?.authoredNetworks ?? []).find((n) => n.name === name);
    const members = [
      ...new Set([...Object.keys(priorNet?.members ?? {}), ...Object.keys(next?.members ?? {})]),
    ]
      .filter((id) => selected.has(id))
      .sort();
    bindings.push(...chainBindings(members));
  }
  return bindings;
};

/**
 * Reconcile unselected global siblings when a slug migration, bridge/network shift, route
 * hostname collision, or missing applied-state recovery occurs: running siblings migrate into
 * `finalSelected`, stopped/idle siblings are never woken (and cleaned up on network/route
 * conflicts), and `bindings` couples only the services that actually conflict or share a changed
 * network so unrelated groups remain isolated.
 */
export const reconcileSelectedGlobalSiblings = Effect.fn("GlobalApp.reconcileSelectedSiblings")(
  function* (input: {
    readonly provider: RuntimeProviderShape;
    readonly desired: AppPlanBase;
    readonly prior: AppPlanBase | undefined;
    readonly replacement: AppPlanBase | undefined;
    readonly selectedIds: ReadonlySet<string>;
    readonly disabledIds: ReadonlySet<string>;
    readonly closeSelection: (ids: Iterable<string>) => Set<string>;
  }) {
    const { provider, desired, prior, replacement, selectedIds, disabledIds, closeSelection } = input;
    const networkingChanged =
      prior !== undefined && globalNetworkingSignature(prior) !== globalNetworkingSignature(desired);
    const missingPriorPartial =
      prior === undefined &&
      replacement === undefined &&
      selectedIds.size < Object.keys(desired.services).length;
    const conflictingRoutePairs: Array<readonly [string, string]> = [];
    const conflictingRouteOwners = new Set<string>();
    if (prior !== undefined) {
      const claimantsByHost = new Map<string, Set<string>>();
      for (const route of desired.routes) {
        const claimant = String(route.service);
        if (!selectedIds.has(claimant)) continue;
        const set = claimantsByHost.get(route.hostname) ?? new Set<string>();
        set.add(claimant);
        claimantsByHost.set(route.hostname, set);
      }
      for (const route of prior.routes) {
        const owner = String(route.service);
        const claimants = claimantsByHost.get(route.hostname);
        if (claimants === undefined || selectedIds.has(owner)) continue;
        conflictingRouteOwners.add(owner);
        for (const claimant of claimants) conflictingRoutePairs.push([owner, claimant]);
      }
    }

    if (
      replacement === undefined &&
      !networkingChanged &&
      conflictingRouteOwners.size === 0 &&
      !missingPriorPartial
    ) {
      return {
        finalSelected: closeSelection(selectedIds),
        removeIdle: [] as ReadonlyArray<ServiceRuntimeInfo>,
        dropIds: new Set<string>(),
        bindings: [] as ReadonlyArray<readonly [string, string]>,
      };
    }

    const observed = yield* provider.list({ app: desired.id, includeUnplanned: true });
    const root = desired.identity?.appRoot ?? desired.root;
    const ownedByService = new Map<string, ServiceRuntimeInfo[]>();
    for (const row of observed) {
      if (
        row.app === desired.id &&
        row.providerId === desired.provider &&
        row.appRoot === root &&
        row.containerId !== undefined
      ) {
        const name = String(row.service);
        const list = ownedByService.get(name) ?? [];
        list.push(row);
        ownedByService.set(name, list);
      }
    }

    const candidateIds = new Set<string>();
    if (replacement !== undefined || networkingChanged) {
      for (const id of Object.keys((replacement ?? prior)?.services ?? {})) {
        if (!selectedIds.has(id)) candidateIds.add(id);
      }
      for (const id of ownedByService.keys()) {
        if (!selectedIds.has(id)) candidateIds.add(id);
      }
    } else if (missingPriorPartial) {
      for (const id of ownedByService.keys()) {
        if (!selectedIds.has(id)) candidateIds.add(id);
      }
    } else {
      for (const id of conflictingRouteOwners) {
        if (!selectedIds.has(id)) candidateIds.add(id);
      }
    }

    const joinedIds = new Set<string>(selectedIds);
    const idleById = new Map<string, ReadonlyArray<ServiceRuntimeInfo>>();
    const dropIds = new Set<string>();

    for (const id of candidateIds) {
      const rows = ownedByService.get(id) ?? [];
      const active = rows.some((row) => isActiveRunStatus(row.status));
      const explicitlyStopped = rows.length > 0 && !active;
      const enabledInDesired = Object.hasOwn(desired.services, id) && !disabledIds.has(id);
      if (enabledInDesired && (active || (replacement !== undefined && !explicitlyStopped))) {
        joinedIds.add(id);
      } else if (!missingPriorPartial) {
        dropIds.add(id);
        if (replacement === undefined && rows.length > 0) {
          idleById.set(id, rows);
        }
      }
    }

    const finalSelected = closeSelection(joinedIds);
    const removeIdle: ServiceRuntimeInfo[] = [];
    for (const id of finalSelected) {
      dropIds.delete(id);
      idleById.delete(id);
    }
    for (const rows of idleById.values()) removeIdle.push(...rows);

    const bindings: Array<readonly [string, string]> = [
      ...conflictingRoutePairs.filter(
        ([owner, claimant]) => finalSelected.has(owner) && finalSelected.has(claimant),
      ),
      ...(prior !== undefined && networkingChanged
        ? changedNetworkBindings(prior, desired, finalSelected)
        : []),
    ];

    return { finalSelected, removeIdle, dropIds, bindings };
  },
);

export const removeIdleGlobalContainers = (
  provider: RuntimeProviderShape,
  rows: ReadonlyArray<ServiceRuntimeInfo>,
) =>
  Effect.forEach(rows, (row) => Effect.asVoid(provider.bringDownObserved(row, "remove")), {
    concurrency: 1,
    discard: true,
  });

/** Filter `disabledIds` to only services with no remaining container on `provider`, so failed cleanups stay recorded. */
export const removableDisabledGlobalIds = Effect.fn("GlobalApp.removableDisabledIds")(function* (
  provider: RuntimeProviderShape,
  prior: AppPlanBase | undefined,
  disabledIds: ReadonlySet<string>,
): Effect.fn.Return<ReadonlySet<string>> {
  if (prior === undefined || disabledIds.size === 0) return disabledIds;
  const candidateIds = [...disabledIds].filter((id) => Object.hasOwn(prior.services, id));
  if (candidateIds.length === 0) return disabledIds;
  const observed = yield* Effect.result(provider.list({ app: prior.id, includeUnplanned: true }));
  if (observed._tag === "Failure") return new Set();
  const stillPresent = new Set(
    observed.success
      .filter((s) => s.app === prior.id && s.providerId === prior.provider && s.containerId !== undefined)
      .map((s) => String(s.service)),
  );
  return new Set([...disabledIds].filter((id) => !stillPresent.has(id)));
});

/** Merge newly built selected services into the prior applied plan, keeping sibling metadata & route indices valid. */
export const mergeGlobalRecordedPlan = Effect.fn("GlobalApp.mergeRecordedPlan")(function* (
  built: AppPlanBase,
  prior: AppPlanBase | undefined,
  disabledIds: ReadonlySet<string> = new Set(),
) {
  const selected = new Set(Object.keys(built.services));
  const retained = new Set(
    Object.keys(prior?.services ?? {}).filter((id) => !selected.has(id) && !disabledIds.has(id)),
  );
  const accumulator = makeRouteAccumulator();
  const mapRouteError = mapFailures(
    (cause: { readonly message: string }) =>
      new GlobalAppError({
        operation: "start",
        message: cause.message,
        remediation:
          "Run `lando global:restart` to recreate every global service from its current definition.",
      }),
  );
  const builtRouteRefs: Array<ServicePlan["routes"]> = built.routes.map(() => []);
  for (const [i, route] of built.routes.entries()) {
    if (selected.has(String(route.service))) {
      builtRouteRefs[i] = yield* accumulator
        .add(route, { path: ["routes", route.hostname] })
        .pipe(mapRouteError);
    }
  }
  const priorRouteRefs = new Map<number, ReadonlyArray<number>>();
  for (const [i, route] of (prior?.routes ?? []).entries()) {
    const id = String(route.service);
    if (retained.has(id)) {
      const refs = yield* accumulator
        .add(route, { path: ["services", id, "routes", route.hostname] })
        .pipe(mapRouteError);
      priorRouteRefs.set(
        i,
        refs.map((ref) => ref.index),
      );
    }
  }
  const services: AppPlanBase["services"] = {
    ...Object.fromEntries(
      Object.entries(built.services).map(([id, s]) => [
        id,
        { ...s, routes: s.routes.flatMap((ref) => builtRouteRefs[ref.index] ?? []) },
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(prior?.services ?? {})
        .filter(([id]) => retained.has(id))
        .map(([id, s]) => [
          id,
          {
            ...s,
            routes: s.routes.flatMap((ref) =>
              (priorRouteRefs.get(ref.index) ?? []).map((index) => ({ index })),
            ),
          },
        ]),
    ),
  };
  const stores = new Map(built.stores.map((s) => [s.name, s]));
  for (const s of prior?.stores ?? []) if (!stores.has(s.name)) stores.set(s.name, s);
  const networking = mergeNetworking(built.networking, prior?.networking, retained);
  const { primaryService, ...rest } = built;
  return {
    ...rest,
    services,
    ...(primaryService !== undefined && Object.hasOwn(services, primaryService) ? { primaryService } : {}),
    routes: accumulator.routes,
    stores: [...stores.values()],
    ...(networking === undefined ? {} : { networking }),
  } satisfies AppPlanBase;
});

const missingServiceError = (
  requested: ReadonlyArray<string>,
  missing: ReadonlyArray<string>,
  available: ReadonlyArray<string>,
  resolution?: GlobalResolution,
) =>
  new GlobalServiceMissingError({
    message: `Global service(s) not available in the global app: ${missing.join(", ")}.`,
    requested: [...requested],
    available: [...available],
    remediation: missing
      .map((id) => {
        const row = resolution?.entries.find((e) => e.id === id);
        if (row?.state === "disabled") return `Run \`lando global:enable ${id}\` to enable ${id}.`;
        if (row?.state === "blocked" || row?.state === "unverified") {
          return `${id}: ${row.reasons.join(", ")}. Run \`lando global:list\` and repair its provider capability or dependency requirements.`;
        }
        return `Install the plugin that contributes ${id}, then run \`lando global:list\`.`;
      })
      .join(" "),
  });

/** Locked, idempotent ensure for global services required by an app or subsystem. */
export const ensureGlobalServicesRunning = Effect.fn("GlobalApp.ensureRunning")(
  function* (options: EnsureGlobalServicesOptions) {
    const requested = options.services;
    const { plan } = yield* installAndLoadGlobalPlan({ services: requested });
    const events = yield* EventService;
    const planServices = Object.values(plan.services);
    const available = planServices.map((s) => String(s.name));
    const availableSet = new Set(available);
    const missing = requested.filter((id) => !availableSet.has(id));
    const verifyPolicy = yield* capturePolicyRevisionGuard();

    yield* events.publish(
      PreGlobalStartEvent.make({
        scope: "global",
        app: globalAppRef(plan),
        plan,
        triggeredBy: "ensure-running",
        ensuringServices: [...requested],
        cached: false,
        timestamp: now(),
      }),
    );

    const selectedProvider = yield* (yield* RuntimeProviderRegistry).select(plan.provider);
    if (missing.length > 0) {
      const resolution = yield* readGlobalResolution({
        providerId: plan.provider,
        providerCapabilities: selectedProvider.capabilities,
      });
      return yield* Effect.fail(missingServiceError(requested, missing, available, resolution));
    }

    yield* verifyPolicy;
    const { prior, provider, replacement, strictPlan } = yield* prepareGlobalApply(plan, selectedProvider);
    const resolution = yield* readGlobalResolution({
      providerId: plan.provider,
      providerCapabilities: provider.capabilities,
    });
    const disabledIds = new Set(resolution.entries.filter((e) => !e.enabled).map((e) => e.id));
    const initial = includeAvailableDependencies(requested, planServices);
    const newlyDisabled = [...initial].filter((id) => disabledIds.has(id));
    if (newlyDisabled.length > 0) {
      return yield* Effect.fail(
        missingServiceError(
          requested,
          newlyDisabled,
          available.filter((id) => !disabledIds.has(id)),
          resolution,
        ),
      );
    }
    const {
      finalSelected: requestedSet,
      removeIdle,
      dropIds,
    } = yield* reconcileSelectedGlobalSiblings({
      provider,
      desired: plan,
      prior,
      replacement,
      selectedIds: initial,
      disabledIds,
      closeSelection: (ids) => includeAvailableDependencies(ids, planServices),
    });
    const selected = planServices.filter((s) => requestedSet.has(String(s.name)));
    const planToApply: AppPlan =
      selected.length === planServices.length
        ? plan
        : {
            ...plan,
            services: Object.fromEntries(
              Object.entries(plan.services).filter(([, s]) => requestedSet.has(String(s.name))),
            ),
          };

    const ordinaryPlan = withOrdinaryMounts(planToApply);
    yield* publishStartWarnings(ordinaryPlan);
    const { plan: realizedPlan, certificates } = yield* prepareServiceCertificates(ordinaryPlan);
    const preparedOverlays = yield* prepareDebuggerOverlay(realizedPlan);
    const builtPlan = yield* withBuildProvider((yield* BuildOrchestrator).build(realizedPlan), provider);
    const removableDisabled = yield* removableDisabledGlobalIds(provider, prior, disabledIds);
    const droppedIds = new Set([...removableDisabled, ...dropIds]);
    const shrinkRecord =
      prior !== undefined && [...droppedIds].some((id) => Object.hasOwn(prior.services, id));
    const finalPlan = yield* mergeGlobalRecordedPlan(builtPlan, prior, droppedIds);
    const beforeApply = Effect.gen(function* () {
      yield* verifyPolicy;
      if (replacement !== undefined) {
        yield* retireGlobalReplacement(provider, replacement, builtPlan);
      } else if (removeIdle.length > 0) {
        yield* removeIdleGlobalContainers(provider, removeIdle);
      }
    });
    const applied = yield* applyActivation({
      provider,
      plan: projectDebuggerOverlay(builtPlan, preparedOverlays),
      credentialPlan: { ...plan, services: { ...plan.services, ...builtPlan.services } },
      previousPlan: prior,
      ...(strictPlan === undefined ? {} : { volumeBaseline: strictPlan }),
      certificates,
      reconcile: false,
      ...(shrinkRecord ? { complete: true } : {}),
      recordedPlan: finalPlan,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      beforeApply,
    });

    const ready = yield* waitForServiceReadiness({
      provider,
      plan: finalPlan,
      services: selected.map((s) => s.name),
      credentialUnready: applied.credentialUnready,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const servicesStarted = startedServices(
      yield* collectPlanConnections(finalPlan, ready),
      applied.services,
    );
    yield* events.publish(
      PostGlobalStartEvent.make({
        scope: "global",
        app: globalAppRef(plan),
        plan: realizedPlan,
        cached: false,
        timestamp: now(),
      }),
    );
    return {
      app: plan.name,
      servicesStarted,
      ...(applied.credentialChanges === undefined ? {} : { credentialChanges: applied.credentialChanges }),
    } satisfies EnsureGlobalServicesResult;
  },
  (effect, options: EnsureGlobalServicesOptions) =>
    interruptOnAbort(withGlobalMutation(effect), options.signal),
);
export type EnsureGlobalServicesError = Effect.Error<ReturnType<typeof ensureGlobalServicesRunning>>;

export type GlobalConsumerAdmissionServices = EnsureGlobalServicesServices | RouterService;
export interface GlobalConsumerAdmission {
  readonly plan: AppPlanBase;
  readonly signal?: AbortSignal;
  readonly landofileRouter?: RouterConfig;
  readonly setupRouter?: boolean;
}
export const requiresGlobalConsumerAdmission = (plan: AppPlanBase): boolean =>
  (plan.requires?.globalServices.length ?? 0) > 0 || (routerEnabled(plan) && plan.routes.length > 0);

export interface ActiveGlobalConsumerAdmission {
  readonly id: string;
  readonly name: string;
  readonly kind: "user" | "scratch";
  readonly root: string;
  readonly provider: string;
  readonly services: ReadonlyArray<string>;
  readonly globalServices: ReadonlyArray<string>;
  readonly routes: ReadonlyArray<string>;
}

const activeAdmissions = new Map<symbol, ActiveGlobalConsumerAdmission>();

export const activeGlobalConsumerAdmissions = (): ReadonlyArray<ActiveGlobalConsumerAdmission> => [
  ...activeAdmissions.values(),
];

export const globalServiceAdmissionLockKey = (id: string): string =>
  `global-service-admission-${encodeURIComponent(id).replace(/[^a-zA-Z0-9._-]/g, "_")}`;

/** Acquire per-service consumer admission locks in deterministic order (shared for consumers, exclusive for disable). */
export const withGlobalServiceAdmissionLocks = <A, E, R>(
  ids: ReadonlyArray<string>,
  mode: "shared" | "exclusive",
  body: Effect.Effect<A, E, R>,
  options?: { readonly timeoutMs?: number; readonly resource?: string },
): Effect.Effect<A, E | StateStoreError, R | StateStore> => {
  const ordered = [...new Set(ids)].sort();
  if (ordered.length === 0) return body;
  return Effect.flatMap(StateStore, (stateStore) =>
    ordered.reduceRight<Effect.Effect<A, E | StateStoreError, R>>(
      (inner, id) =>
        stateStore.withLock(globalServiceAdmissionLockKey(id), inner, {
          mode,
          ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          resource: options?.resource ?? `global service ${id}`,
        }),
      body,
    ),
  );
};

/** Guard destructive global lifecycle/policy actions against tearing down services reserved by an active app activation. */
export const withExclusiveGlobalServiceMutation = <A, E, R>(
  operation: string,
  serviceIds: ReadonlyArray<string>,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | GlobalAppError, R | StateStore> => {
  const unique = [...new Set(serviceIds)].sort();
  if (unique.length === 0) return body;
  return Effect.gen(function* () {
    const selected = new Set(unique);
    const reservations = activeGlobalConsumerAdmissions().flatMap((admission) => {
      const matched = admission.globalServices.filter((id) => selected.has(id));
      return matched.length === 0
        ? []
        : [`Active app activation for ${admission.name} (${admission.root}) reserves ${matched.join(", ")}.`];
    });
    if (reservations.length > 0) {
      return yield* Effect.fail(
        new GlobalAppError({
          operation,
          message: reservations.join(" "),
          remediation: "Wait for the active application activation to finish, then retry.",
        }),
      );
    }
    const lockedExit = yield* withGlobalServiceAdmissionLocks(unique, "exclusive", Effect.exit(body), {
      timeoutMs: 0,
      resource: `global service ${operation} (${unique.join(", ")})`,
    }).pipe(
      mapFailures(
        (cause) =>
          new GlobalAppError({
            operation,
            message: `An active application activation currently reserves one or more selected global services (${unique.join(", ")}).`,
            remediation: "Wait for the active application activation to finish, then retry.",
            cause,
          }),
      ),
    );
    return yield* lockedExit;
  });
};

/** Ensure required global services and router setup succeed before a user or scratch app activates. */
export const withGlobalConsumerAdmission = Effect.fnUntraced(function* <A, E, R>(
  request: GlobalConsumerAdmission,
  body: Effect.Effect<A, E, R>,
) {
  const { plan, signal } = request;
  if (!requiresGlobalConsumerAdmission(plan)) return yield* interruptOnAbort(body, signal);
  const routed = routerEnabled(plan) && plan.routes.length > 0;
  const required = new Set(plan.requires?.globalServices ?? []);

  yield* requireSelectableRouter(plan);
  const router = routed ? yield* RouterService : undefined;
  if (router !== undefined && plan.router?.id !== undefined && router.id !== plan.router.id) {
    return yield* Effect.fail(
      new GlobalAutoStartError({
        app: plan.name,
        services: [...required],
        message: `Plan router ${plan.router.id} differs from the active router ${router.id}.`,
        remediation:
          "Retry startup to plan with the selected router, or restore defaultRouterService to the plan's router.",
      }),
    );
  }
  if (router !== undefined && plan.router?.id === undefined) required.add(router.id);

  const routerConfig =
    router === undefined
      ? undefined
      : {
          defaultDomain: yield* resolveProxyDefaultDomain,
          ...(yield* resolveRouterConfigForApp(request.landofileRouter)),
        };

  if (required.size === 0) {
    if (router?.prepare !== undefined && routerConfig !== undefined) yield* router.prepare(routerConfig);
    if (request.setupRouter && router !== undefined && routerConfig !== undefined) {
      yield* Effect.scoped(router.setup(routerConfig));
    }
    return yield* interruptOnAbort(body, signal);
  }

  const mapAdmissionFailure = (cause: unknown) =>
    cause instanceof AppPlacementError ||
    cause instanceof ServiceNotReadyError ||
    cause instanceof GlobalAutoStartError
      ? cause
      : new GlobalAutoStartError({
          app: plan.name,
          services: [...required],
          message: `Global services required by ${plan.name} could not be admitted before activation.`,
          remediation:
            causeRemediation(cause) ??
            "Run `lando global:list`, repair or enable the required services, then retry application startup.",
          cause,
        });

  const admissionGlobalServices = [
    ...new Set([...required, ...(routed && plan.router?.id !== undefined ? [plan.router.id] : [])]),
  ].sort();
  const admissionToken = Symbol(`global-consumer:${plan.id}`);
  const admissionEntry: ActiveGlobalConsumerAdmission = {
    id: String(plan.id),
    name: plan.name,
    kind: Object.hasOwn(plan.extensions, "@lando/core/scratch") ? "scratch" : "user",
    root: plan.identity?.appRoot ?? plan.root,
    provider: String(plan.provider),
    services: Object.keys(plan.services).sort(),
    globalServices: admissionGlobalServices,
    routes: routed ? [...new Set(plan.routes.map((r) => r.hostname))].sort() : [],
  };

  const outcome = yield* withGlobalServiceAdmissionLocks(
    admissionGlobalServices,
    "shared",
    Effect.gen(function* () {
      const admitted = yield* Effect.exit(
        interruptOnAbort(
          withGlobalMutation(
            Effect.gen(function* () {
              if (router?.prepare !== undefined && routerConfig !== undefined)
                yield* router.prepare(routerConfig);
              yield* ensureGlobalServicesRunning({
                services: [...required],
                ...(signal === undefined ? {} : { signal }),
              });
              const providerId = yield* globalCreateProviderId();
              if (providerId !== plan.provider) {
                return yield* Effect.fail(
                  new AppPlacementError({
                    app: {
                      kind: admissionEntry.kind,
                      id: plan.id,
                      root: plan.root,
                    },
                    desiredProviderId: plan.provider,
                    realizedProviderId: providerId,
                    message: `Application provider ${plan.provider} differs from the required global service provider ${providerId}.`,
                    remediation: "Use the active global provider before starting this application.",
                  }),
                );
              }
              if (request.setupRouter && router !== undefined && routerConfig !== undefined) {
                yield* Effect.scoped(router.setup(routerConfig));
              }
              activeAdmissions.set(admissionToken, admissionEntry);
            }),
          ).pipe(mapFailureErrors(mapAdmissionFailure)),
          signal,
        ),
      );
      if (Exit.isFailure(admitted)) return Exit.failCause(admitted.cause);
      return yield* Effect.exit(interruptOnAbort(body, signal));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          activeAdmissions.delete(admissionToken);
        }),
      ),
    ),
    { resource: `global consumer admission for ${plan.name}` },
  ).pipe(mapFailures(mapAdmissionFailure));

  return yield* outcome;
});
