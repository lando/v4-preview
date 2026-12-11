import { adoptionReceiptsFromSummary } from "@lando/container-runtime/native-ownership";
import { AppResolveError, GlobalAppError, type ToolingExecError } from "@lando/sdk/errors";
import {
  PostGlobalDestroyEvent,
  PostGlobalRebuildEvent,
  PostGlobalStartEvent,
  PostGlobalStopEvent,
  PreGlobalDestroyEvent,
  PreGlobalRebuildEvent,
  PreGlobalStartEvent,
  PreGlobalStopEvent,
} from "@lando/sdk/events";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppPlanBase,
  type AppRef,
  ContainerBringDownReceipt,
  DestroyAppOutcome,
  DestroyAppResult,
  type ProviderId,
  type ServiceContainerChange,
  type ServiceName,
  type ServicePlan,
  type ServiceShutdownObservation,
  StartAppResult,
  StartedService,
  StopAppOutcome,
  StopAppResult,
  addVolumeRemovalCounts,
  isActiveRunStatus,
  noVolumesRemoved,
  volumesRemovedAny,
} from "@lando/sdk/schema";
import {
  type ApplyOptions,
  BuildOrchestrator,
  EnvironmentValueResolver,
  EventService,
  FileSystem,
  GlobalAppService,
  RouterService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { DateTime, Effect, Layer, Ref, Result, Schema } from "effect";

import { routerEnabled } from "../config/router-config.ts";
import {
  type GlobalResolution,
  installAndLoadGlobalPlan,
  loadGlobalPlan,
  readGlobalResolution,
} from "../global-app/catalog.ts";
import {
  type GlobalMutationServices,
  globalCreateProviderId,
  globalObserveProviderId,
  withGlobalMutation,
} from "../global-app/placement.ts";
import {
  type GlobalRouterStartupPlan,
  appliedGlobalRouterStartupPlan,
  recordGlobalRouterStartupPlan,
  requireSelectableGlobalRouter,
  revalidateAppliedGlobalRouterStartup,
  routerBackingServices,
  serviceGroups,
  withGlobalRouterStartupPlanObserver,
  withdrawGlobalRoutes,
} from "../global-app/routing.ts";
import { makeGlobalAppServiceForRoot } from "../global-app/service.ts";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { applyActivation } from "../lifecycle/activation-apply.ts";
import { forgetCredentialConvergenceFailures } from "../lifecycle/credential-convergence-failures.ts";
import { settleOrdinaryFailure } from "../lifecycle/failure-compensation.ts";
import { routeOwnerFromGlobalTeardown, routeOwnerFromPlan } from "../lifecycle/route-owner.ts";
import {
  republishRetainedRoutes,
  settleRoutesTask,
  withdrawOwnerRoutes,
} from "../lifecycle/route-withdrawal.ts";
import { removeServiceCertificates } from "../lifecycle/service-certificate-paths.ts";
import { prepareServiceCertificates } from "../lifecycle/service-certificates.ts";
import { completeStartup } from "../lifecycle/startup-completion.ts";
import { CertificateAuthorityResolver } from "../plugins/certificate-authority-resolver.ts";
import { TeardownProvider, requireOwningEngine } from "../providers/app-placement.ts";
import { type AppliedStateProvider, resolveTeardownEvidence } from "../providers/applied-state-resolution.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { observeRuntime, prepareTeardownOwners, runtimeOnline } from "../providers/runtime-observation.ts";
import { withBuildProvider } from "../services/build-orchestrator.ts";
import { BuildOwner } from "../services/build-owner.ts";
import { removeAppBuildOutput } from "../services/build-transcript-cleanup.ts";
import { hasDebuggerConsumer } from "../subsystems/debugger-host.ts";
import { unavailableRouterReason } from "../subsystems/proxy/api.ts";
import * as DeferredCertificateAuthority from "../subsystems/proxy/deferred-certificate-authority.ts";
import { RouterServiceRegistry, layerSelected } from "../subsystems/proxy/registry.ts";
import {
  type PreparedDebuggerOverlay,
  prepareDebuggerOverlay,
  projectDebuggerOverlay,
} from "../subsystems/start-overlay-registry.ts";
import { canonicalMissingAppRoot } from "./app-mutation-lock.ts";
import { missingRootAppliedTarget } from "./applied-state-target.ts";
import { collectObservedConnections, startedServices } from "./connection-collector.ts";
import { currentDataRoot, serviceInDataRoot } from "./data-root-scope.ts";
import { withDestroyProgress } from "./destroy-progress.ts";
import {
  capturePolicyRevisionGuard,
  includeAvailableDependencies,
  mergeGlobalRecordedPlan,
  prepareGlobalApply,
  reconcileSelectedGlobalSiblings,
  removableDisabledGlobalIds,
  removeIdleGlobalContainers,
  retireGlobalReplacement,
  withExclusiveGlobalServiceMutation,
} from "./global-ensure.ts";
import { tearDownOrphans } from "./orphan-teardown.ts";
import { ownedCleanupChanged, prepareOwnedResourceCleanupFrom } from "./owned-resource-teardown.ts";
import { withShutdownObservations } from "./shutdown-observations.ts";
import { publishStartWarnings } from "./start-warnings.ts";
import { stopIdleApp } from "./stop-idle.ts";
import { preflightStopApp } from "./stop-internal.ts";
import { stopUnplannedContainers } from "./stop-unplanned.ts";
import { availableServiceList, unknownPlanServiceError } from "./unknown-service.ts";

const now = () => DateTime.nowUnsafe();

export { availableServiceList as availableGlobalServiceList };

export const globalAppRef = (plan: Pick<AppPlanBase, "id" | "root">): AppRef => ({
  kind: "global",
  id: plan.id,
  root: plan.root,
});

export const withGlobalLifecycleEvents = Effect.fnUntraced(function* <A, E, R, PreE, PreR, PostE, PostR>(
  events: {
    readonly pre: () => Effect.Effect<void, PreE, PreR>;
    readonly post: (value: A) => Effect.Effect<void, PostE, PostR>;
  },
  body: Effect.Effect<A, E, R>,
) {
  yield* events.pre();
  const result = yield* body;
  yield* events.post(result);
  return result;
});

type GlobalSelectionCommand = "meta:global:start" | "meta:global:info" | "meta:global:status";

export const unknownGlobalServiceError = ({
  commandId,
  requested,
  services,
  withRemediation,
}: {
  readonly commandId: GlobalSelectionCommand;
  readonly requested: string;
  readonly services: Readonly<Record<string, { readonly name: string }>>;
  readonly withRemediation: boolean;
}): ToolingExecError =>
  unknownPlanServiceError({
    prefix: commandId,
    tool: commandId,
    requested,
    services,
    planLabel: "global app plan",
    remediation: (first) =>
      withRemediation ? `Example: lando ${commandId.slice("meta:".length)} --service ${first}` : undefined,
  });

export const selectGlobalServices = <
  S extends { readonly name: string; readonly dependsOn: ReadonlyArray<{ readonly service: string }> },
>({
  commandId,
  requested,
  services,
  expandDependencies,
}: {
  readonly commandId: GlobalSelectionCommand;
  readonly requested: ReadonlyArray<string> | undefined;
  readonly services: Readonly<Record<string, S>>;
  readonly expandDependencies: boolean;
}): Effect.Effect<ReadonlyArray<S>, ToolingExecError> => {
  const available = Object.values(services);
  if (!requested?.length) return Effect.succeed(available);
  const names = new Set(available.map((s) => String(s.name)));
  const missing = requested.find((name) => !names.has(name));
  if (missing !== undefined) {
    return Effect.fail(
      unknownGlobalServiceError({
        commandId,
        requested: missing,
        services,
        withRemediation: commandId !== "meta:global:info",
      }),
    );
  }
  const selected = expandDependencies
    ? includeAvailableDependencies(requested, available)
    : new Set(requested);
  return Effect.succeed(available.filter((s) => selected.has(String(s.name))));
};

const stripExcludedRoutes = (plan: AppPlanBase, excluded: ReadonlySet<string> | undefined): AppPlanBase => {
  if (excluded === undefined || excluded.size === 0) return plan;
  if (!plan.routes.some((r) => excluded.has(String(r.service)))) return plan;
  const indexMap = new Map<number, number>();
  const routes: Array<(typeof plan.routes)[number]> = [];
  for (const [oldIndex, route] of plan.routes.entries()) {
    if (excluded.has(String(route.service))) continue;
    indexMap.set(oldIndex, routes.length);
    routes.push(route);
  }
  const services = Object.fromEntries(
    Object.entries(plan.services).map(([id, svc]) => [
      id,
      excluded.has(id)
        ? { ...svc, routes: [] }
        : {
            ...svc,
            routes: svc.routes.flatMap((ref) => {
              const next = indexMap.get(ref.index);
              return next === undefined ? [] : [{ ...ref, index: next }];
            }),
          },
    ]),
  );
  return { ...plan, routes, services };
};

export const applyGlobalServiceGroups = Effect.fn("GlobalServices.applyGroups")(function* <
  E,
  R,
  BeforeE = never,
  BeforeR = never,
>(
  plan: AppPlan,
  apply: {
    readonly provider: PreparedRuntimeProvider;
    readonly services: ReadonlyArray<ServicePlan>;
    readonly replacement?: AppPlanBase;
    readonly options: Pick<ApplyOptions, "complete" | "reconcile" | "signal">;
    readonly recordedPlan?: AppPlanBase;
    readonly previousPlan?: AppPlanBase;
    readonly volumeBaseline?: AppPlanBase;
    readonly disabledIds?: ReadonlySet<string>;
    readonly shrinkRecord?: boolean;
    readonly bindings?: ReadonlyArray<readonly [string, string]>;
    readonly routeExcludedIds?: ReadonlySet<string>;
    readonly preparedOverlays?: PreparedDebuggerOverlay;
    readonly beforeApply?: Effect.Effect<void, BeforeE, BeforeR>;
  },
  build: (plan: AppPlan) => Effect.Effect<AppPlan, E, R>,
) {
  const selectedPlan: AppPlan = {
    ...plan,
    services: Object.fromEntries(apply.services.map((s) => [s.name, s])),
  };
  yield* publishStartWarnings(selectedPlan);
  const session = yield* (yield* EnvironmentValueResolver).openSession();
  const preparedOverlays = apply.preparedOverlays ?? (yield* prepareDebuggerOverlay(selectedPlan));
  let recordedPlan: AppPlanBase = apply.recordedPlan ?? plan;
  const changes = new Map<string, ServiceContainerChange>();
  const credentialUnready = new Set<ServiceName>();
  const credentials: NonNullable<
    Effect.Success<ReturnType<typeof applyActivation>>["credentialChanges"]
  >[number][] = [];

  const outcomes = yield* Effect.forEach(
    apply.replacement === undefined ? serviceGroups(apply.services, apply.bindings) : [apply.services],
    (group) =>
      Effect.gen(function* () {
        const names = group.map((s) => s.name);
        const groupPlan: AppPlan = { ...plan, services: Object.fromEntries(group.map((s) => [s.name, s])) };
        const result = yield* settleOrdinaryFailure(
          Effect.gen(function* () {
            const { plan: builtPlan, certificates } = yield* prepareServiceCertificates(
              yield* build(groupPlan),
            );
            const nextRecorded =
              apply.recordedPlan === undefined
                ? { ...recordedPlan, services: { ...recordedPlan.services, ...builtPlan.services } }
                : yield* mergeGlobalRecordedPlan(builtPlan, recordedPlan, apply.disabledIds);
            const beforeApply =
              apply.beforeApply === undefined && apply.replacement === undefined
                ? undefined
                : Effect.gen(function* () {
                    if (apply.beforeApply !== undefined) yield* apply.beforeApply;
                    if (apply.replacement !== undefined) {
                      yield* retireGlobalReplacement(apply.provider, apply.replacement, builtPlan);
                    }
                  });
            const applied = yield* applyActivation({
              provider: apply.provider,
              plan: projectDebuggerOverlay(builtPlan, preparedOverlays),
              credentialPlan: plan,
              previousPlan: apply.previousPlan,
              ...(apply.volumeBaseline === undefined ? {} : { volumeBaseline: apply.volumeBaseline }),
              certificates,
              ...apply.options,
              environment: session,
              ...(apply.options.reconcile === true || apply.recordedPlan !== undefined
                ? {
                    recordedPlan: nextRecorded,
                    ...(apply.shrinkRecord === true ? { complete: true } : {}),
                  }
                : {}),
              completionPlan: nextRecorded,
              ...(beforeApply === undefined ? {} : { beforeApply }),
            });
            for (const [k, v] of Object.entries(applied.services ?? {})) changes.set(k, v);
            credentials.push(...(applied.credentialChanges ?? []));
            for (const n of applied.credentialUnready ?? []) credentialUnready.add(n);
            recordedPlan = nextRecorded;
          }),
        );
        return { names, result };
      }),
    { concurrency: 1 },
  );

  const failures = outcomes.flatMap(({ names, result }) =>
    Result.isFailure(result) ? [{ names: [...names], error: result.failure }] : [],
  );
  const started = new Set(
    outcomes.flatMap(({ names, result }) => (Result.isSuccess(result) ? [...names] : [])),
  );
  const publishPlan = stripExcludedRoutes(recordedPlan, apply.routeExcludedIds);
  return {
    builtPlan: publishPlan,
    services: Object.values(publishPlan.services).filter((s) => started.has(s.name)),
    failures,
    changes: Object.fromEntries(changes),
    credentialUnready,
    ...(credentials.length === 0 ? {} : { credentialChanges: credentials }),
  };
}, Effect.scoped);

export interface GlobalStartOptions {
  readonly services?: ReadonlyArray<string>;
  readonly signal?: AbortSignal;
  readonly preparedOverlays?: PreparedDebuggerOverlay;
  readonly loaded?: Effect.Success<ReturnType<typeof installAndLoadGlobalPlan>>;
}
export const GlobalStartResultSchema = Schema.Struct({
  app: StartAppResult.fields.app,
  servicesStarted: StartAppResult.fields.servicesStarted,
  credentialChanges: StartAppResult.fields.credentialChanges,
});
export type GlobalStartResult = typeof GlobalStartResultSchema.Type;

export const globalStart = Effect.fn("GlobalStart.start")(
  function* (options: GlobalStartOptions = {}) {
    const loaded =
      options.loaded ??
      (yield* installAndLoadGlobalPlan(options.services === undefined ? {} : { services: options.services }));
    const router = yield* RouterService;
    const initiallySelected = yield* selectGlobalServices({
      commandId: "meta:global:start",
      services: loaded.plan.services,
      requested: options.services,
      expandDependencies: true,
    });
    const available = Object.values(loaded.plan.services);
    const backing = routerBackingServices(loaded.plan, router.id).filter((id) =>
      available.some((s) => s.name === id),
    );
    const closeSelection = (ids: Iterable<string>): Set<string> => {
      const selected = includeAvailableDependencies(ids, available);
      return routerEnabled(loaded.plan) && loaded.plan.routes.some((r) => selected.has(r.service))
        ? includeAvailableDependencies([...selected, ...backing], available)
        : selected;
    };
    const selectedIds = closeSelection(initiallySelected.map((s) => String(s.name)));
    yield* requireSelectableGlobalRouter(loaded.plan, selectedIds);

    const events = yield* EventService;
    const selectedProvider = yield* (yield* RuntimeProviderRegistry).select(loaded.plan.provider);
    const builds = yield* BuildOrchestrator;
    const verifyPolicy = yield* capturePolicyRevisionGuard();
    return yield* withGlobalLifecycleEvents(
      {
        pre: () =>
          events.publish(
            PreGlobalStartEvent.make({
              scope: "global",
              app: globalAppRef(loaded.plan),
              plan: loaded.plan,
              triggeredBy: "meta:global:start",
              ensuringServices: [],
              cached: false,
              timestamp: now(),
            }),
          ),
        post: () =>
          events.publish(
            PostGlobalStartEvent.make({
              scope: "global",
              app: globalAppRef(loaded.plan),
              plan: loaded.plan,
              cached: false,
              timestamp: now(),
            }),
          ),
      },
      Effect.gen(function* () {
        yield* verifyPolicy;
        const { provider, replacement, prior, strictPlan } = yield* prepareGlobalApply(
          loaded.plan,
          selectedProvider,
        );
        const resolution = yield* readGlobalResolution({
          providerId: loaded.plan.provider,
          providerCapabilities: provider.capabilities,
        });
        const disabledIds = new Set(resolution.entries.filter((e) => !e.enabled).map((e) => e.id));
        const { finalSelected, removeIdle, dropIds, bindings } = yield* reconcileSelectedGlobalSiblings({
          provider,
          desired: loaded.plan,
          prior,
          replacement,
          selectedIds,
          disabledIds,
          closeSelection,
        });
        const removableDisabledIds = yield* removableDisabledGlobalIds(provider, prior, disabledIds);
        const uncleanedDisabled =
          prior === undefined
            ? []
            : [...disabledIds].filter(
                (id) => Object.hasOwn(prior.services, id) && !removableDisabledIds.has(id),
              );
        const droppedFromPrior =
          prior === undefined
            ? new Set<string>()
            : new Set(
                [...removableDisabledIds, ...dropIds].filter((id) => Object.hasOwn(prior.services, id)),
              );
        const recordedPlanOptions =
          prior === undefined
            ? {}
            : options.services?.length || uncleanedDisabled.length > 0 || droppedFromPrior.size > 0
              ? {
                  recordedPlan: prior,
                  disabledIds: droppedFromPrior,
                  ...(droppedFromPrior.size > 0 ? { shrinkRecord: true } : {}),
                }
              : {};
        let idleCleaned = false;
        const beforeApply = Effect.gen(function* () {
          yield* verifyPolicy;
          if (!idleCleaned && removeIdle.length > 0) {
            yield* removeIdleGlobalContainers(provider, removeIdle);
            idleCleaned = true;
          }
        });
        yield* requireSelectableGlobalRouter(loaded.plan, finalSelected);
        const applied = yield* applyGlobalServiceGroups(
          loaded.plan,
          {
            provider,
            services: available.filter((s) => finalSelected.has(s.name)),
            ...(prior === undefined ? {} : { previousPlan: prior }),
            ...(strictPlan === undefined ? {} : { volumeBaseline: strictPlan }),
            ...(replacement === undefined ? {} : { replacement }),
            ...(options.preparedOverlays === undefined ? {} : { preparedOverlays: options.preparedOverlays }),
            ...recordedPlanOptions,
            ...(bindings.length === 0 ? {} : { bindings }),
            routeExcludedIds: disabledIds,
            beforeApply,
            options: {
              reconcile: false,
              ...(options.signal === undefined ? {} : { signal: options.signal }),
            },
          },
          (plan) => withBuildProvider(builds.build(plan), provider),
        );
        yield* recordGlobalRouterStartupPlan(appliedGlobalRouterStartupPlan(loaded.plan, applied.services));
        const outcome = yield* completeStartup({
          policy: "global-groups",
          operation: "start",
          provider,
          router,
          outcome: applied,
          beforeRoutes: verifyPolicy,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        const planOrder = new Map(Object.keys(loaded.plan.services).map((id, i) => [id, i]));
        const servicesStarted = [
          ...startedServices(
            yield* collectObservedConnections(outcome.builtPlan, outcome.ready),
            applied.changes,
          ),
        ].sort((a, b) => (planOrder.get(a.name) ?? 0) - (planOrder.get(b.name) ?? 0));
        return {
          app: loaded.plan.name,
          servicesStarted,
          ...(applied.credentialChanges === undefined
            ? {}
            : { credentialChanges: applied.credentialChanges }),
        } satisfies GlobalStartResult;
      }),
    );
  },
  (effect, _options: GlobalStartOptions = {}) => withGlobalMutation(effect),
);
export type GlobalStartError = Effect.Error<ReturnType<typeof globalStart>>;
export type GlobalStartServices = Effect.Services<ReturnType<typeof globalStart>>;

export interface GlobalRebuildOptions {
  readonly signal?: AbortSignal;
}
export const GlobalRebuildResultSchema = Schema.Struct({
  app: Schema.String,
  materialized: Schema.Boolean,
  servicesRebuilt: Schema.Array(StartedService),
  credentialChanges: StartAppResult.fields.credentialChanges,
});
export type GlobalRebuildResult = typeof GlobalRebuildResultSchema.Type;

export const globalRebuild = Effect.fn("GlobalRebuild.rebuild")(
  function* (options: GlobalRebuildOptions = {}) {
    const loaded = yield* installAndLoadGlobalPlan();
    const services = Object.values(loaded.plan.services);
    if (services.length === 0) {
      const revalidate = revalidateAppliedGlobalRouterStartup(loaded.plan);
      yield* withdrawGlobalRoutes(yield* RouterService, loaded.plan).pipe(
        Effect.tapError(() => Effect.asVoid(Effect.result(revalidate))),
      );
      yield* revalidate;
      return { app: loaded.plan.name, materialized: true, servicesRebuilt: [] } satisfies GlobalRebuildResult;
    }
    yield* requireSelectableGlobalRouter(loaded.plan, new Set(services.map((s) => String(s.name))));
    const preparedOverlays = yield* prepareDebuggerOverlay(loaded.plan);
    const selectedProvider = yield* (yield* RuntimeProviderRegistry).select(loaded.plan.provider);
    const { provider, replacement, strictPlan } = yield* prepareGlobalApply(loaded.plan, selectedProvider);
    const events = yield* EventService;
    const builder = yield* BuildOrchestrator;
    const router = yield* RouterService;
    const verifyPolicy = yield* capturePolicyRevisionGuard();
    const rebuildServiceNames = services.map((s) => String(s.name));
    return yield* withGlobalLifecycleEvents(
      {
        pre: () =>
          events.publish(
            PreGlobalRebuildEvent.make({
              scope: "global",
              app: globalAppRef(loaded.plan),
              plan: loaded.plan,
              timestamp: now(),
            }),
          ),
        post: ({ result }) =>
          events.publish(
            PostGlobalRebuildEvent.make({
              scope: "global",
              app: globalAppRef(loaded.plan),
              plan: loaded.plan,
              services: result.servicesRebuilt.map((s) => s.name),
              timestamp: now(),
            }),
          ),
      },
      Effect.gen(function* () {
        yield* verifyPolicy;
        const resolution = yield* readGlobalResolution({
          providerId: loaded.plan.provider,
          providerCapabilities: provider.capabilities,
        });
        const disabledIds = new Set(resolution.entries.filter((e) => !e.enabled).map((e) => e.id));
        // `withGlobalMutation` stays held across rebuild, so checking exclusive admission locks
        // before teardown guarantees no already-admitted consumer is mid-activation, while any
        // new consumer blocks on `withGlobalMutation` until rebuild completes and pre-rebuild /
        // build hooks can still run nested policy changes cleanly.
        yield* withExclusiveGlobalServiceMutation(
          "rebuild",
          rebuildServiceNames,
          replacement !== undefined
            ? retireGlobalReplacement(provider, replacement, loaded.plan)
            : Effect.asVoid(
                provider.bringDown(
                  { app: loaded.plan.id, plan: loaded.plan },
                  { containers: "remove", volumes: false, removeState: false },
                ),
              ),
        );
        const applied = yield* applyGlobalServiceGroups(
          loaded.plan,
          {
            provider,
            services,
            ...(strictPlan === undefined ? {} : { volumeBaseline: strictPlan }),
            routeExcludedIds: disabledIds,
            preparedOverlays,
            beforeApply: verifyPolicy,
            options: {
              reconcile: true,
              complete: true,
              ...(options.signal === undefined ? {} : { signal: options.signal }),
            },
          },
          (plan) => builder.build(plan, { refresh: true }),
        );
        const revalidate = revalidateAppliedGlobalRouterStartup(
          appliedGlobalRouterStartupPlan(loaded.plan, applied.services),
        );
        const outcome = yield* completeStartup({
          policy: "global-groups",
          operation: "rebuild",
          provider,
          router,
          outcome: applied,
          beforeRoutes: verifyPolicy,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }).pipe(Effect.tapError(() => Effect.asVoid(Effect.result(revalidate))));
        yield* revalidate;
        const servicesRebuilt = startedServices(
          yield* collectObservedConnections(outcome.builtPlan, outcome.ready),
          applied.changes,
        );
        return {
          builtPlan: outcome.builtPlan,
          result: {
            app: outcome.builtPlan.name,
            materialized: true,
            servicesRebuilt,
            ...(applied.credentialChanges === undefined
              ? {}
              : { credentialChanges: applied.credentialChanges }),
          } satisfies GlobalRebuildResult,
        };
      }),
    ).pipe(Effect.map(({ result }) => result));
  },
  (effect, _options: GlobalRebuildOptions = {}) => withGlobalMutation(effect),
);
export type GlobalRebuildError = Effect.Error<ReturnType<typeof globalRebuild>>;
export type GlobalRebuildServices = Effect.Services<ReturnType<typeof globalRebuild>>;

export const resolveGlobalTeardown = Effect.fn("GlobalApp.resolveTeardown")(function* (
  intent: "stop" | "destroy" = "stop",
) {
  const paths = yield* (yield* GlobalAppService).paths;
  const root = AbsolutePath.make(yield* canonicalMissingAppRoot(paths.root));
  const registry = yield* RuntimeProviderRegistry;
  const explicit = yield* TeardownProvider;
  const providerId = explicit ?? (yield* globalObserveProviderId);
  const recorded = yield* registry.readAppliedPlanStrict({ id: AppId.make("global"), provider: providerId });
  const plans =
    recorded !== undefined && (recorded.identity?.appRoot ?? recorded.root) === root ? [recorded] : [];
  const provider = yield* registry.select(providerId);
  if (intent !== "destroy" || explicit === undefined) yield* requireOwningEngine(provider, "global", plans);
  const ownership = yield* registry.resourceOwnership?.(providerId, root) ?? Effect.succeed(undefined);
  if (intent === "destroy" && (ownership !== undefined || plans.length > 0))
    yield* prepareTeardownOwners([provider]);
  const observedProvider: AppliedStateProvider = {
    ...provider,
    appliedStateInventory: Effect.succeed({ plans, unreadable: [] }),
    isAvailable: observeRuntime(provider).pipe(
      Effect.flatMap((obs) =>
        obs.kind === "unavailable"
          ? obs.error === undefined
            ? Effect.succeed(false)
            : Effect.fail(obs.error)
          : Effect.succeed(true),
      ),
    ),
    runtimeOnline: runtimeOnline(provider),
    ...(registry.resourceOwnership === undefined
      ? {}
      : { resourceOwnership: () => Effect.succeed(ownership) }),
    canCleanupOwnedResources: Effect.succeed(provider.cleanupOwnedResources !== undefined),
  };
  const evidence = yield* resolveTeardownEvidence(
    root,
    [observedProvider],
    { kind: "global", id: "global" },
    yield* currentDataRoot,
  );
  if (evidence.kind === "applied") yield* missingRootAppliedTarget(evidence.plan, root);
  const materialized = yield* (yield* FileSystem).exists(paths.distLandofile);
  return { paths: { ...paths, root }, provider, evidence, materialized, explicit: explicit !== undefined };
});
export type GlobalTeardown = Effect.Success<ReturnType<typeof resolveGlobalTeardown>>;

export const globalTeardownAppRef = (resolved: GlobalTeardown) => ({
  kind: "global" as const,
  id: resolved.evidence.kind === "applied" ? resolved.evidence.plan.id : AppId.make("global"),
  root: resolved.paths.root,
});

export const resolveGlobalStopSelection = Effect.fn("GlobalApp.resolveStopSelection")(function* (
  resolved: GlobalTeardown,
  requested: ReadonlyArray<string>,
  options?: { readonly requireOnline?: boolean; readonly resolution?: GlobalResolution },
) {
  const ev = resolved.evidence;
  const serviceRows =
    ev.kind === "applied"
      ? Object.values(ev.plan.services)
      : ev.kind === "orphans"
        ? ev.groups.flatMap((g) => g.services.map((s) => ({ name: s.service })))
        : [];
  const available = Object.fromEntries(serviceRows.map((s) => [String(s.name), s]));
  const missing = requested.find((name) => !Object.hasOwn(available, name));
  if (missing !== undefined) {
    return yield* Effect.fail(
      unknownPlanServiceError({
        prefix: "meta:global:stop",
        tool: "meta:global:stop",
        requested: missing,
        services: available,
        planLabel: "global app plan",
        remediation: (first) => `Example: lando global:stop --service ${first}`,
      }),
    );
  }
  if (ev.kind !== "applied") {
    return yield* Effect.fail(
      new AppResolveError({
        message: "Service-scoped global:stop requires applied global state on the active provider.",
        reason: "mismatch",
        detail: "provider-resources",
        remediation: "Restore the matching applied state before retrying service-scoped global:stop.",
      }),
    );
  }
  const online = yield* runtimeOnline(resolved.provider);
  if (options?.requireOnline && !online) {
    return yield* Effect.fail(
      new AppResolveError({
        message:
          "The applied global provider is offline; selected containers and routes could not be removed.",
        reason: "mismatch",
        detail: "provider-resources",
        remediation: "Start the applied provider and repeat the selected cleanup command.",
      }),
    );
  }
  const observed = online ? yield* resolved.provider.list({ app: ev.plan.id, includeUnplanned: true }) : [];
  const receipts = (ev.ownership ?? []).flatMap(adoptionReceiptsFromSummary);
  const owned = observed.filter(
    (s) =>
      s.app === ev.plan.id &&
      s.appRoot === resolved.paths.root &&
      serviceInDataRoot(s, ev.plan.identity?.dataRoot, receipts) &&
      s.providerId === ev.plan.provider &&
      s.containerId !== undefined,
  );
  const activeNames = new Set(owned.filter((s) => isActiveRunStatus(s.status)).map((s) => String(s.service)));
  const selected = new Set(requested);
  const updateRoutes = online && ev.plan.routes.some((r) => selected.has(String(r.service)));
  const retainedRoutes = ev.plan.routes.filter(
    (r) => !selected.has(String(r.service)) && activeNames.has(String(r.service)),
  );
  const routePolicy =
    updateRoutes && retainedRoutes.length > 0
      ? yield* (
          options?.resolution === undefined ? readGlobalResolution() : Effect.succeed(options.resolution)
        ).pipe(Effect.result)
      : undefined;
  const disabled = new Set(
    routePolicy?._tag === "Success"
      ? routePolicy.success.entries.filter((e) => !e.enabled).map((e) => e.id)
      : [],
  );
  return {
    plan: ev.plan,
    services: Object.values(ev.plan.services)
      .reverse()
      .flatMap((s) => (selected.has(String(s.name)) ? owned.filter((o) => o.service === s.name) : [])),
    routes: updateRoutes ? retainedRoutes.filter((r) => !disabled.has(String(r.service))) : undefined,
    routePolicyError: routePolicy?._tag === "Failure" ? routePolicy.failure : undefined,
  };
});

export const executeGlobalStopSelection = Effect.fn("GlobalApp.stopSelection")(function* (
  resolved: GlobalTeardown,
  selection: Effect.Success<ReturnType<typeof resolveGlobalStopSelection>>,
) {
  const services: string[] = [];
  const containers: ContainerBringDownReceipt[] = [];
  const observations: Array<readonly ServiceShutdownObservation[] | undefined> = [];
  for (const service of selection.services) {
    const { shutdownObservations, ...receipt } = yield* resolved.provider.bringDownObserved(service, "stop");
    observations.push(shutdownObservations);
    containers.push(receipt);
    if (receipt.action === "removed" || receipt.action === "stopped") services.push(String(service.service));
  }
  if (selection.routePolicyError !== undefined) return yield* Effect.fail(selection.routePolicyError);
  if (selection.routes !== undefined) {
    yield* republishRetainedRoutes(
      selection.routes,
      routeOwnerFromPlan(selection.plan),
      selection.services.map((s) => String(s.service)),
    );
  }
  return withShutdownObservations({ changed: services.length > 0, services, containers }, ...observations);
});

const stopReceipt = (
  containers: ReadonlyArray<ContainerBringDownReceipt>,
  ...observations: Array<readonly ServiceShutdownObservation[] | undefined>
) => {
  const services = [
    ...new Set(containers.flatMap((c) => (c.action === "stopped" ? [String(c.service)] : []))),
  ];
  return withShutdownObservations(
    { changed: services.length > 0, services, volumesRemoved: { ...noVolumesRemoved }, containers },
    ...observations,
  );
};

export const stopGlobalResources = Effect.fn("GlobalApp.stopResources")(function* (resolved: GlobalTeardown) {
  const ev = resolved.evidence;
  if (ev.kind === "applied") {
    const stopped = yield* resolved.provider.bringDown(
      { app: ev.plan.id, plan: ev.plan },
      { containers: "stop" },
    );
    const unplanned = yield* stopUnplannedContainers(ev.plan, resolved.provider);
    const list =
      stopped.kind === "no-op" ? unplanned.containers : [...stopped.containers, ...unplanned.containers];
    return stopReceipt(list, stopped.shutdownObservations, unplanned.shutdownObservations);
  }
  if (ev.kind === "orphans") {
    const registry = yield* RuntimeProviderRegistry;
    const containers: ContainerBringDownReceipt[] = [];
    const obs: Array<readonly ServiceShutdownObservation[] | undefined> = [];
    for (const group of ev.groups) {
      const provider = yield* registry.select(group.providerId);
      for (const service of group.services) {
        const { shutdownObservations, ...receipt } = yield* provider.bringDownObserved(service, "stop");
        containers.push(receipt);
        obs.push(shutdownObservations);
      }
    }
    return stopReceipt(containers, ...obs);
  }
  return stopReceipt([]);
});

export const removeGlobalResources = Effect.fn("GlobalApp.removeResources")(function* (
  resolved: GlobalTeardown,
  options: { readonly volumes: boolean; readonly removeState: boolean; readonly purge?: boolean },
  preparedCleanup?: Effect.Success<ReturnType<typeof prepareOwnedResourceCleanupFrom>>,
) {
  const ev = resolved.evidence;
  if (ev.kind === "absent") {
    return withShutdownObservations({
      changed: false,
      services: [] as string[],
      volumesRemoved: { ...noVolumesRemoved },
    });
  }
  const cleanup =
    preparedCleanup ??
    (yield* prepareOwnedResourceCleanupFrom(ev.ownership ?? [], resolved.paths.root, options, {
      owner: { kind: "global", id: AppId.make("global") },
      ...(resolved.explicit ? { forgetForeign: true } : {}),
    }));
  if (ev.kind === "orphans") {
    const removed = yield* tearDownOrphans({
      root: resolved.paths.root,
      groups: ev.groups,
      options: { volumes: options.volumes, purgeCaches: false },
      ownedCleanup: cleanup,
    });
    return withShutdownObservations(
      {
        changed:
          removed.services.length > 0 || volumesRemovedAny(removed.volumesRemoved) || removed.ownedChanged,
        services: removed.services,
        volumesRemoved: removed.volumesRemoved,
      },
      removed.shutdownObservations,
    );
  }
  const base =
    ev.kind === "applied"
      ? yield* resolved.provider
          .bringDown(
            { app: ev.plan.id, plan: ev.plan },
            { containers: "remove", volumes: options.volumes, removeState: options.removeState },
          )
          .pipe(
            Effect.map((destroyed) =>
              destroyed.kind === "removed"
                ? withShutdownObservations(
                    {
                      changed: true,
                      services: Object.values(ev.plan.services)
                        .reverse()
                        .map((s) => String(s.name)),
                      volumesRemoved: destroyed.volumesRemoved,
                    },
                    destroyed.shutdownObservations,
                  )
                : withShutdownObservations(
                    { changed: false, services: [] as string[], volumesRemoved: { ...noVolumesRemoved } },
                    destroyed.shutdownObservations,
                  ),
            ),
          )
      : { changed: false, services: [] as string[], volumesRemoved: { ...noVolumesRemoved } };
  const removed = yield* cleanup;
  return withShutdownObservations(
    {
      changed: base.changed || ownedCleanupChanged(removed),
      services: [...new Set([...base.services, ...removed.servicesRemoved])],
      volumesRemoved: addVolumeRemovalCounts(base.volumesRemoved, removed.volumesRemoved),
    },
    "shutdownObservations" in base ? base.shutdownObservations : undefined,
  );
});

export const executeGlobalTeardown = Effect.fn("GlobalApp.teardown")(function* (
  resolved: GlobalTeardown,
  options:
    | { readonly intent: "stop" | "halt" }
    | {
        readonly intent: "destroy";
        readonly volumes: boolean;
        readonly removeState: boolean;
        readonly purge?: boolean;
      },
) {
  const ev = resolved.evidence;
  if (ev.kind === "absent") return stopReceipt([]);
  if (options.intent !== "destroy" && (yield* resolved.provider.getStatus).state === "idle") {
    if (ev.kind !== "applied") return stopReceipt([]);
    const target: ResolvedAppTarget = {
      phase: "applied",
      plan: ev.plan,
      root: resolved.paths.root,
      app: globalTeardownAppRef(resolved),
    };
    yield* stopIdleApp(target, yield* preflightStopApp(target, "idle"));
    const routes =
      options.intent === "stop" ? (yield* withdrawOwnerRoutes(routeOwnerFromPlan(ev.plan))).kind : undefined;
    return { ...stopReceipt([]), changed: true, ...(routes === undefined ? {} : { routes }) };
  }
  if (options.intent !== "destroy") return yield* stopGlobalResources(resolved);

  const cleanup = yield* prepareOwnedResourceCleanupFrom(ev.ownership ?? [], resolved.paths.root, options, {
    owner: { kind: "global", id: AppId.make("global") },
    ...(resolved.explicit ? { forgetForeign: true } : {}),
  });
  const events = yield* EventService;
  const app = globalTeardownAppRef(resolved);
  const payload = {
    scope: "global" as const,
    app,
    evidence: ev.kind,
    volumes: options.volumes,
    purge: options.purge === true,
  };
  return yield* withGlobalLifecycleEvents(
    {
      pre: () => events.publish(PreGlobalDestroyEvent.make({ ...payload, timestamp: now() })),
      post: (result) =>
        events.publish(
          PostGlobalDestroyEvent.make({
            ...payload,
            outcome: result.changed ? "destroyed" : "unchanged",
            timestamp: now(),
          }),
        ),
    },
    withDestroyProgress({
      events,
      plan: { id: app.id, name: "global" },
      children: { fileSync: false, snapshots: false, provider: true, hostProxy: false, proxy: true },
      work: Effect.fnUntraced(function* (tree) {
        yield* tree.startTask("provider");
        const res = yield* removeGlobalResources(resolved, options, cleanup).pipe(
          Effect.tapError(() => tree.failTask("provider")),
        );
        yield* tree.completeTask("provider");
        yield* tree.startTask("routes");
        const withdrawal = yield* withdrawOwnerRoutes(routeOwnerFromGlobalTeardown(resolved)).pipe(
          Effect.tapError(() => tree.failTask("routes")),
        );
        yield* settleRoutesTask(tree, withdrawal);
        return { ...res, routes: withdrawal.kind };
      }),
    }),
  );
});

export const GlobalStopResultSchema = Schema.Struct({
  app: StopAppResult.fields.app,
  outcome: StopAppOutcome,
  materialized: Schema.Boolean.annotate({
    description: "Whether the global app has a materialized Landofile.",
  }),
  servicesStopped: StopAppResult.fields.servicesStopped,
  containers: Schema.Array(ContainerBringDownReceipt).annotate({
    description:
      "What the stop did to each global service container: stopped, already-stopped, or absent. Stop never removes one.",
  }),
  shutdownObservations: StopAppResult.fields.shutdownObservations,
});
export type GlobalStopResult = typeof GlobalStopResultSchema.Type;
export interface GlobalStopOptions {
  readonly services?: ReadonlyArray<string>;
  readonly target?: { readonly root: AbsolutePath; readonly providerId: ProviderId };
  readonly triggeredBy?: typeof PreGlobalStopEvent.Type.triggeredBy;
}

const teardownServiceIds = (loaded: GlobalTeardown): ReadonlyArray<string> =>
  loaded.evidence.kind === "applied"
    ? Object.keys(loaded.evidence.plan.services)
    : loaded.evidence.kind === "orphans"
      ? loaded.evidence.groups.flatMap((g) => g.services.map((s) => String(s.service)))
      : [];

const stopGlobal = Effect.fn("GlobalStop.stop")(
  function* (options: GlobalStopOptions, intent: "stop" | "halt") {
    const loaded = yield* resolveGlobalTeardown();
    const unchanged = {
      app: "global",
      outcome: "unchanged" as const,
      materialized: loaded.materialized,
      servicesStopped: [] as string[],
      containers: [] as ContainerBringDownReceipt[],
    } satisfies GlobalStopResult;
    if (loaded.evidence.kind === "absent") {
      if (intent === "stop" && !options.services?.length) {
        yield* withdrawOwnerRoutes(routeOwnerFromGlobalTeardown(loaded));
      }
      return unchanged;
    }
    const selection = options.services?.length
      ? yield* resolveGlobalStopSelection(loaded, options.services)
      : undefined;
    if (selection?.services.length === 0) {
      yield* executeGlobalStopSelection(loaded, selection);
      return unchanged;
    }
    const affectedIds = options.services?.length ? options.services : teardownServiceIds(loaded);
    const events = yield* EventService;
    const app = globalTeardownAppRef(loaded);
    return yield* withExclusiveGlobalServiceMutation(
      intent,
      affectedIds,
      withGlobalLifecycleEvents(
        {
          pre: () =>
            events.publish(
              PreGlobalStopEvent.make({
                scope: "global",
                app,
                triggeredBy: options.triggeredBy ?? "meta:global:stop",
                timestamp: now(),
              }),
            ),
          post: () => events.publish(PostGlobalStopEvent.make({ scope: "global", app, timestamp: now() })),
        },
        Effect.gen(function* () {
          const receipt =
            selection === undefined
              ? yield* executeGlobalTeardown(loaded, { intent })
              : yield* executeGlobalStopSelection(loaded, selection);
          if (
            selection === undefined &&
            intent === "stop" &&
            !("routes" in receipt && receipt.routes !== undefined)
          ) {
            yield* withdrawOwnerRoutes(routeOwnerFromGlobalTeardown(loaded));
          }
          return withShutdownObservations(
            {
              app: "global",
              outcome: receipt.changed ? ("stopped" as const) : ("unchanged" as const),
              materialized: loaded.materialized,
              servicesStopped: receipt.services,
              containers: "containers" in receipt ? receipt.containers : [],
            },
            receipt.shutdownObservations,
          ) satisfies GlobalStopResult;
        }),
      ),
    );
  },
  (effect, options: GlobalStopOptions = {}) =>
    Effect.gen(function* () {
      if (options.target === undefined) return yield* withGlobalMutation(effect);
      const root = AbsolutePath.make(yield* canonicalMissingAppRoot(options.target.root));
      const configuredRoot = yield* canonicalMissingAppRoot((yield* (yield* GlobalAppService).paths).root);
      const targeted = GlobalAppService.of({
        ...makeGlobalAppServiceForRoot(Effect.succeed(root), yield* FileSystem),
        providerId: Effect.succeed(options.target.providerId),
      });
      const targetedWork =
        configuredRoot === root
          ? effect
          : Effect.gen(function* () {
              const routers = yield* Effect.serviceOption(RouterServiceRegistry);
              const authorities = yield* Effect.serviceOption(CertificateAuthorityResolver);
              if (routers._tag === "None" || authorities._tag === "None") {
                return yield* Effect.fail(
                  new GlobalAppError({
                    operation: "target-router",
                    message: "The router cannot be safely rebound to the discovered global root.",
                    remediation:
                      "Run the command with that installation's roots, or provide router and certificate-authority registries in the embedded runtime.",
                  }),
                );
              }
              const current = yield* RouterService;
              if (unavailableRouterReason(current) !== undefined) {
                return yield* effect.pipe(
                  Effect.provide(
                    Layer.fresh(layerSelected).pipe(
                      Layer.provide(
                        Layer.mergeAll(
                          Layer.succeed(RouterServiceRegistry, routers.value),
                          Layer.succeed(CertificateAuthorityResolver, authorities.value),
                        ),
                      ),
                    ),
                  ),
                );
              }
              const selected = yield* routers.value.select({ explicit: current.id });
              const authority = DeferredCertificateAuthority.layer.pipe(
                Layer.provide(Layer.succeed(CertificateAuthorityResolver, authorities.value)),
              );
              return yield* effect.pipe(
                Effect.provide(Layer.fresh(selected.layer).pipe(Layer.provide(authority))),
              );
            });
      return yield* withGlobalMutation(targetedWork).pipe(
        Effect.provideService(GlobalAppService, targeted),
        Effect.provideService(TeardownProvider, options.target.providerId),
      );
    }),
);

export const globalStop = (options: GlobalStopOptions = {}) => stopGlobal(options, "stop");
export const haltGlobalRuntime = () => stopGlobal({}, "halt");
export type GlobalStopError = Effect.Error<ReturnType<typeof globalStop>>;
export type GlobalStopServices = Effect.Services<ReturnType<typeof globalStop>>;

export interface GlobalRestartOptions {
  readonly signal?: AbortSignal;
}
export type GlobalRestartResult = GlobalStartResult;
export const GlobalRestartResultSchema = GlobalStartResultSchema;

export const globalRestart = Effect.fn("GlobalRestart.restart")(
  function* (options: GlobalRestartOptions = {}) {
    yield* globalCreateProviderId();
    const current = yield* loadGlobalPlan();
    const preparedOverlays =
      current.materialized && hasDebuggerConsumer(current.plan)
        ? yield* prepareDebuggerOverlay(current.plan)
        : undefined;
    const loaded = yield* installAndLoadGlobalPlan();
    yield* requireSelectableGlobalRouter(
      loaded.plan,
      new Set(Object.values(loaded.plan.services).map((s) => String(s.name))),
    );
    yield* haltGlobalRuntime();
    const appliedPlan = yield* Ref.make<GlobalRouterStartupPlan | undefined>(undefined);
    const revalidate = Effect.flatMap(Ref.get(appliedPlan), revalidateAppliedGlobalRouterStartup);
    const result = yield* globalStart({
      loaded,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(preparedOverlays === undefined ? {} : { preparedOverlays }),
    }).pipe(
      (effect) => withGlobalRouterStartupPlanObserver(effect, (plan) => Ref.set(appliedPlan, plan)),
      Effect.tapError((error) =>
        error._tag === "GlobalAppError" && error.operation !== "start"
          ? Effect.void
          : Effect.asVoid(Effect.result(revalidate)),
      ),
    );
    yield* revalidate;
    return result;
  },
  (effect, _options: GlobalRestartOptions = {}) => withGlobalMutation(effect),
);
export type GlobalRestartError = Effect.Error<ReturnType<typeof globalRestart>>;
export type GlobalRestartServices = Effect.Services<ReturnType<typeof globalRestart>>;

export interface GlobalDestroyOptions {
  readonly providerId?: ProviderId;
  readonly volumes?: boolean;
  readonly purge?: boolean;
}
export const GlobalDestroyResultSchema = Schema.Struct({
  app: DestroyAppResult.fields.app,
  outcome: DestroyAppOutcome,
  materialized: Schema.Boolean.annotate({
    description: "Whether the global app has a materialized Landofile.",
  }),
  servicesDestroyed: DestroyAppResult.fields.servicesDestroyed,
  dataVolumesRemoved: DestroyAppResult.fields.dataVolumesRemoved,
  cacheVolumesRemoved: DestroyAppResult.fields.cacheVolumesRemoved,
  shutdownObservations: DestroyAppResult.fields.shutdownObservations,
  builtImages: DestroyAppResult.fields.builtImages,
});
export type GlobalDestroyResult = typeof GlobalDestroyResultSchema.Type;

export const globalDestroy = Effect.fn("GlobalDestroy.destroy")(
  function* (options: GlobalDestroyOptions = {}) {
    const loaded = yield* resolveGlobalTeardown("destroy").pipe(
      Effect.provideService(TeardownProvider, options.providerId),
    );
    const owner =
      loaded.evidence.kind === "applied"
        ? BuildOwner.fromPlan(loaded.evidence.plan)
        : BuildOwner.root(loaded.paths.root);
    const removeBuildOutput = removeAppBuildOutput(owner, String(loaded.provider.id), options.providerId, {
      images: options.purge === true ? "remove" : "release",
    });
    const routeOwner = routeOwnerFromGlobalTeardown(loaded);
    const cleanupHostState = Effect.gen(function* () {
      if (options.providerId !== undefined) return;
      yield* removeServiceCertificates(routeOwner.ownerKey);
      yield* forgetCredentialConvergenceFailures(routeOwner.ownerKey);
    });
    if (loaded.evidence.kind === "absent") {
      if (options.providerId === undefined) yield* withdrawOwnerRoutes(routeOwner);
      yield* cleanupHostState;
      return {
        app: "global",
        outcome: "unchanged" as const,
        materialized: loaded.materialized,
        servicesDestroyed: [],
        dataVolumesRemoved: false,
        cacheVolumesRemoved: false,
        builtImages: yield* removeBuildOutput,
      } satisfies GlobalDestroyResult;
    }
    return yield* withExclusiveGlobalServiceMutation(
      "destroy",
      teardownServiceIds(loaded),
      Effect.gen(function* () {
        const receipt = yield* executeGlobalTeardown(loaded, {
          intent: "destroy",
          volumes: options.purge === true || options.volumes === true,
          removeState: true,
          purge: options.purge === true,
        });
        const builtImages = yield* removeBuildOutput;
        yield* cleanupHostState;
        return withShutdownObservations(
          {
            app: "global",
            outcome: receipt.changed ? ("destroyed" as const) : ("unchanged" as const),
            materialized: loaded.materialized,
            servicesDestroyed: receipt.services,
            dataVolumesRemoved: receipt.volumesRemoved.data > 0,
            cacheVolumesRemoved: receipt.volumesRemoved.cache > 0,
            builtImages,
          },
          receipt.shutdownObservations,
        ) satisfies GlobalDestroyResult;
      }),
    );
  },
  (effect, _options: GlobalDestroyOptions = {}) => withGlobalMutation(effect),
);
export type GlobalDestroyError = Effect.Error<ReturnType<typeof globalDestroy>>;
export type GlobalDestroyServices = Effect.Services<ReturnType<typeof globalDestroy>>;
export type { GlobalMutationServices };
