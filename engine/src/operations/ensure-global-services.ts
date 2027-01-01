import type {
  DebuggerHostUnavailableError,
  EnvironmentValueResolutionError,
  GlobalDistConflictError,
  GlobalLandofilePathConflictError,
  GlobalServiceCollisionError,
  PlanReplanRequiredError,
  PluginManifestError,
  SecretNotFoundError,
  SecretReferenceInvalidError,
  SecretStoreUnavailableError,
  ServiceNotReadyError,
  ToolingExecError,
} from "@lando/sdk/errors";
import { GlobalAppError, GlobalServiceMissingError } from "@lando/sdk/errors";
import { PostGlobalStartEvent, PreGlobalStartEvent } from "@lando/sdk/events";
import type { AppPlanBase, StartedService } from "@lando/sdk/schema";
import type { EnvironmentValueResolver } from "@lando/sdk/services";
import {
  type AppPlanner,
  type BuildError,
  BuildOrchestrator,
  EventService,
  type FileSystem,
  GlobalAppService,
  type PluginRegistry,
  RouterService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { DateTime, Effect, Exit, Option } from "effect";
import { routerEnabled } from "../config/router-config.ts";
import type { LoadGlobalPlanError, globalInstall } from "../global-app/catalog.ts";
import {
  captureGlobalEnsureInputs,
  forgetGlobalEnsure,
  globalEnsureChanged,
  globalEnsureRecord,
  observeWarmGlobalServices,
  rememberGlobalEnsure,
} from "../global-app/ensure-cache.ts";
import {
  type GlobalMutationServices,
  selectGlobalCreateProvider,
  withGlobalMutation,
} from "../global-app/placement.ts";
import { type GlobalResolution, readGlobalResolution } from "../global-app/resolution.ts";
import { loadGlobalActivation, withGlobalActivationStorage } from "../global-app/startup-admission.ts";
import { applyActivation } from "../lifecycle/activation-apply.ts";
import { rejoinAppliedRouterAppNetworks } from "../lifecycle/router-networks.ts";
import { prepareServiceCertificates } from "../lifecycle/service-certificates.ts";
import { completeStartup } from "../lifecycle/startup-completion.ts";
import { withBuildProvider } from "../services/build-orchestrator.ts";
import { registerPlanRedaction } from "../services/plan-redaction.ts";
import { debuggerHostConfigured } from "../subsystems/debugger-host.ts";
import { interruptOnAbort } from "../subsystems/healthcheck/attempt.ts";
import { unavailableRouterReason } from "../subsystems/proxy/api.ts";
import { prepareDebuggerOverlay, projectDebuggerOverlay } from "../subsystems/start-overlay-registry.ts";
import { canonicalAppRoot } from "./app-mutation-lock.ts";
import { collectPlanConnections, startedServices } from "./connection-collector.ts";
import { withOrdinaryMounts } from "./file-sync-plan.ts";
import { globalAppRef, includeAvailableDependencies } from "./global-common.ts";
import { withGlobalConsumerReservation } from "./global-consumer-lease.ts";
import {
  advanceGlobalRecordedPlan,
  reconcileGlobalSiblings,
  retireGlobalReplacement,
} from "./global-retained-plan.ts";
import { selectGlobalGroupPlan } from "./global-selected-plan.ts";
import { publishStartWarnings } from "./start-warnings.ts";

const now = () => DateTime.nowUnsafe();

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

export type EnsureGlobalServicesError =
  | import("@lando/sdk/errors").RouteUrlBindingError
  | import("@lando/sdk/errors").CaError
  | import("@lando/sdk/services").FileSystemError
  | DebuggerHostUnavailableError
  | Effect.Error<ReturnType<typeof globalInstall>>
  | Effect.Error<ReturnType<typeof canonicalAppRoot>>
  | Effect.Error<ReturnType<typeof reconcileGlobalSiblings>>
  | EnvironmentValueResolutionError
  | PlanReplanRequiredError
  | ServiceNotReadyError
  | LoadGlobalPlanError
  | BuildError
  | GlobalDistConflictError
  | GlobalLandofilePathConflictError
  | GlobalServiceCollisionError
  | GlobalServiceMissingError
  | PluginManifestError
  | SecretNotFoundError
  | SecretStoreUnavailableError
  | SecretReferenceInvalidError
  | ToolingExecError;

export type EnsureGlobalServicesServices =
  | GlobalMutationServices
  | import("@lando/sdk/services").StateStore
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

const missingServiceError = (
  requested: ReadonlyArray<string>,
  missing: ReadonlyArray<string>,
  available: ReadonlyArray<string>,
  resolution?: GlobalResolution,
): GlobalServiceMissingError =>
  new GlobalServiceMissingError({
    message: `Global service(s) not available in the global app: ${missing.join(", ")}.`,
    requested: [...requested],
    available: [...available],
    remediation: missing
      .map((id) => {
        const row = resolution?.entries.find((entry) => entry.id === id);
        if (row?.state === "disabled") return `Run \`lando global:enable ${id}\` to enable ${id}.`;
        if (row?.state === "blocked" || row?.state === "unverified")
          return `${id}: ${row.reasons.join(", ")}. Run \`lando global:list\` and repair its provider capability or dependency requirements.`;
        return `Install the plugin that contributes ${id}, then run \`lando global:list\`.`;
      })
      .join(" "),
  });

export const ensureGlobalServicesRunning = Effect.fnUntraced(
  function* (
    options: EnsureGlobalServicesOptions,
  ): Effect.fn.Return<EnsureGlobalServicesResult, EnsureGlobalServicesError, EnsureGlobalServicesServices> {
    const requested = options.services;
    const registry = yield* RuntimeProviderRegistry;
    const globalApp = yield* GlobalAppService;
    const root = yield* canonicalAppRoot((yield* globalApp.paths).root);
    const cached = globalEnsureRecord(registry, root);
    if (cached !== undefined) {
      yield* registry.readAppliedPlanStrict(cached.plan);
      const { provider } = yield* selectGlobalCreateProvider();
      const inputs = yield* captureGlobalEnsureInputs(cached.plan, cached.landofile, provider);
      const names = Object.values(cached.plan.services);
      const selected = includeAvailableDependencies(requested, names);
      const known = requested.every((name) => Object.hasOwn(cached.plan.services, name));
      const services = names
        .filter((service) => selected.has(String(service.name)))
        .map((service) => service.name);
      // A configured debugger address is resolved per start, so its consumers take the cold path.
      const debuggerAddressRequired = yield* debuggerHostConfigured({
        ...cached.plan,
        services: Object.fromEntries(
          Object.entries(cached.plan.services).filter(([, service]) => selected.has(String(service.name))),
        ),
      });
      const observed =
        known && inputs?.digest === cached.inputs.digest && !debuggerAddressRequired
          ? yield* observeWarmGlobalServices(cached, provider, services)
          : undefined;
      if (observed !== undefined) {
        return yield* Effect.gen(function* () {
          const events = yield* EventService;
          yield* registerPlanRedaction(cached.plan);
          yield* events.publish(
            PreGlobalStartEvent.make({
              scope: "global",
              app: globalAppRef(cached.plan),
              plan: cached.plan,
              triggeredBy: "ensure-running",
              ensuringServices: [...requested],
              cached: true,
              timestamp: now(),
            }),
          );
          const afterHook = yield* captureGlobalEnsureInputs(cached.plan, cached.landofile, provider);
          if (afterHook?.digest !== cached.inputs.digest) return yield* Effect.fail(globalEnsureChanged());
          const ready = yield* completeStartup({
            policy: "ensure-global",
            provider,
            plan: cached.plan,
            services,
            initial: observed,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
          const afterReadiness = yield* captureGlobalEnsureInputs(cached.plan, cached.landofile, provider);
          if (afterReadiness?.digest !== cached.inputs.digest)
            return yield* Effect.fail(globalEnsureChanged());
          const servicesStarted = startedServices(yield* collectPlanConnections(cached.plan, ready));
          yield* events.publish(
            PostGlobalStartEvent.make({
              scope: "global",
              app: globalAppRef(cached.plan),
              plan: cached.plan,
              cached: true,
              timestamp: now(),
            }),
          );
          return { app: cached.plan.name, servicesStarted };
        }).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Effect.sync(() => forgetGlobalEnsure(registry, root)) : Effect.void,
          ),
        );
      }
      forgetGlobalEnsure(registry, root);
    }
    const canActivate = (plan: AppPlanBase) =>
      requested.length > 0 && requested.every((id) => Object.hasOwn(plan.services, id));
    const activation = yield* loadGlobalActivation(requested, (plan) => Effect.succeed(canActivate(plan)));
    const selectedProvider = yield* activation.selectProvider;

    const plan = activation.loaded.plan;
    const start = startColdGlobalServices(activation, selectedProvider, options);
    // An absent required ID still gets its pre event, but never gets activation authority.
    yield* activation.verifyAdmission;
    return yield* withGlobalActivationStorage(
      plan,
      { provider: selectedProvider, intent: canActivate(plan) ? "activate" : "observe" },
      () => start,
    );
  },
  (effect, options: EnsureGlobalServicesOptions) =>
    interruptOnAbort(withGlobalMutation(effect), options.signal),
);

const startColdGlobalServices = Effect.fnUntraced(function* (
  { loaded, verifyAdmission }: Effect.Success<ReturnType<typeof loadGlobalActivation>>,
  selectedProvider: RuntimeProviderShape,
  options: EnsureGlobalServicesOptions,
) {
  const events = yield* EventService;
  const registry = yield* RuntimeProviderRegistry;
  const requested = options.services;
  const plan = loaded.plan;
  const planServices = Object.values(plan.services);

  yield* verifyAdmission;
  // The frame carries the whole plan, so its sensitive values register before it is published.
  yield* registerPlanRedaction(plan);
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

  yield* verifyAdmission;
  const missing = requested.filter((id) => !Object.hasOwn(plan.services, id));
  if (missing.length > 0) {
    const resolution = yield* readGlobalResolution({
      providerId: plan.provider,
      providerCapabilities: selectedProvider.capabilities,
    });
    return yield* Effect.fail(
      missingServiceError(requested, missing, Object.keys(plan.services), resolution),
    );
  }
  const retained = yield* reconcileGlobalSiblings(plan, selectedProvider, {
    selectedIds: requested,
    close: (ids) => includeAvailableDependencies(ids, planServices),
  });
  const requestedSet = new Set(retained.selectedIds);
  if (
    retained.replacement !== undefined &&
    routerEnabled(plan) &&
    plan.routes.some(({ service }) => requestedSet.has(service))
  ) {
    const router = yield* Effect.serviceOption(RouterService);
    const reason = Option.isSome(router) ? unavailableRouterReason(router.value) : undefined;
    if (Option.isNone(router) || reason !== undefined)
      return yield* new GlobalAppError({
        operation: "ensureRunning",
        message: reason?.message ?? "A router is required to replace the routed global services.",
        remediation:
          reason?.remediation ?? "Select an available router before retrying global service startup.",
      });
  }
  const selected = planServices.filter((service) => requestedSet.has(String(service.name)));
  const planToApply =
    selected.length === planServices.length ? plan : selectGlobalGroupPlan(plan, requestedSet);

  const provider = retained.provider;
  const beforeStartup = yield* captureGlobalEnsureInputs(plan, loaded.landofile, provider);
  const builds = yield* BuildOrchestrator;
  // Managed global service configuration is generated locally and has no sync session lifecycle.
  const ordinaryPlan = withOrdinaryMounts(planToApply);
  yield* publishStartWarnings(ordinaryPlan);
  const { plan: realizedPlan, certificates } = yield* prepareServiceCertificates(ordinaryPlan);
  const preparedOverlays = yield* prepareDebuggerOverlay(realizedPlan);
  const { plan: builtPlan, artifacts } = yield* withBuildProvider(builds.build(realizedPlan), provider);
  const runtimePlan = projectDebuggerOverlay(builtPlan, preparedOverlays);

  yield* verifyAdmission;
  const removalIds = retained.removals.map(({ observation }) => String(observation.service));
  const finalPlan = yield* advanceGlobalRecordedPlan(
    retained.recordedPlan,
    builtPlan,
    retained.disabledIds,
    new Set(removalIds),
  );
  // Historical siblings remain observation evidence, never warm admission inputs.
  const desiredFinalPlan = { ...plan, services: { ...plan.services, ...builtPlan.services } };
  const applied = yield* withGlobalConsumerReservation(
    builtPlan,
    Object.keys(builtPlan.services),
    applyActivation({
      provider,
      plan: runtimePlan,
      credentialPlan: desiredFinalPlan,
      alsoHandled: retained.removals.map(({ observation }) => observation.service),
      previousPlan: retained.recordedPlan,
      ...(retained.strictPlan === undefined ? {} : { volumeBaseline: retained.strictPlan }),
      certificates,
      reconcile: false,
      recordedPlan: finalPlan,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      beforeApply: Effect.gen(function* () {
        yield* verifyAdmission;
        if (retained.replacement !== undefined)
          yield* retireGlobalReplacement(provider, retained.replacement, plan);
        for (const removal of retained.removals)
          yield* provider.bringDownObserved(removal.observation, "remove");
      }),
    }),
    [...retained.joinedIds, ...removalIds],
  );
  yield* rejoinAppliedRouterAppNetworks({
    provider,
    plan: finalPlan,
    appliedServices: selected.map((service) => service.name),
    changes: applied.services,
  });

  const ready = yield* completeStartup({
    policy: "ensure-global",
    provider,
    plan: finalPlan,
    services: selected.map((service) => service.name),
    credentialUnready: applied.credentialUnready,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const servicesStarted = startedServices(
    yield* collectPlanConnections(finalPlan, ready),
    applied.services,
    artifacts,
  );
  yield* verifyAdmission;

  yield* events.publish(
    PostGlobalStartEvent.make({
      scope: "global",
      app: globalAppRef(plan),
      plan: realizedPlan,
      cached: false,
      timestamp: now(),
    }),
  );

  const afterStartup = yield* captureGlobalEnsureInputs(desiredFinalPlan, loaded.landofile, provider);
  if (beforeStartup !== undefined && afterStartup?.digest === beforeStartup.digest)
    rememberGlobalEnsure(registry, desiredFinalPlan, loaded.landofile, afterStartup, ready);
  return {
    app: plan.name,
    servicesStarted,
    ...(applied.credentialChanges === undefined ? {} : { credentialChanges: applied.credentialChanges }),
  };
});
