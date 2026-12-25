import { routerEnabled } from "@lando/engine/config/router-config";
import { type LoadGlobalPlanError, installAndLoadGlobalPlan } from "@lando/engine/global-app/catalog";
import { type GlobalMutationServices, withGlobalMutation } from "@lando/engine/global-app/placement";
import {
  appliedGlobalRouterStartupPlan,
  recordGlobalRouterStartupPlan,
  routerBackingServices,
} from "@lando/engine/global-app/routing";
import { captureGlobalStartupAdmission } from "@lando/engine/global-app/startup-admission";
import { completeStartup } from "@lando/engine/lifecycle/startup-completion";
import { collectObservedConnections, startedServices } from "@lando/engine/operations/connection-collector";
import { includeAvailableDependencies } from "@lando/engine/operations/ensure-global-services";
import { requireSelectableGlobalRouter } from "@lando/engine/operations/global-consumer-admission";
import {
  prepareGlobalReplacement,
  reconcileGlobalSiblings,
} from "@lando/engine/operations/global-retained-plan";
import { applyGlobalServiceGroups } from "@lando/engine/operations/global-service-groups";
import { withArtifactOutcomes } from "@lando/engine/services/build-artifact-outcomes";
import { withBuildProvider } from "@lando/engine/services/build-orchestrator";
import type {
  DebuggerHostUnavailableError,
  GlobalAppError,
  GlobalDistConflictError,
  GlobalLandofilePathConflictError,
  GlobalServiceCollisionError,
  PluginManifestError,
  ProviderConfigError,
  ProviderUnavailableError,
  ProxyApplyError,
  SecretNotFoundError,
  SecretReferenceInvalidError,
  SecretStoreUnavailableError,
  ServiceNotReadyError,
  ToolingExecError,
} from "@lando/sdk/errors";
import { PostGlobalStartEvent, PreGlobalStartEvent } from "@lando/sdk/events";
import { StartAppResult } from "@lando/sdk/schema";
import {
  type AppPlanner,
  type BuildError,
  BuildOrchestrator,
  EventService,
  type FileSystem,
  type GlobalAppService,
  type PluginRegistry,
  type ProviderError,
  RouterService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import type { setupRouter } from "../lifecycle/routes.ts";
import { globalAppRef, selectGlobalServices, withGlobalLifecycleEvents } from "./global-common";

const now = () => DateTime.nowUnsafe();

export interface GlobalStartOptions {
  readonly services?: ReadonlyArray<string>;
  readonly signal?: AbortSignal;
  readonly preparedOverlays?: import("../subsystems/start-overlay-registry.ts").PreparedDebuggerOverlay;
  /** A plan restart already installed and checked before stopping; start skips installing it again. */
  readonly loaded?: Effect.Success<ReturnType<typeof installAndLoadGlobalPlan>>;
}

export const GlobalStartResultSchema = Schema.Struct({
  app: StartAppResult.fields.app,
  servicesStarted: StartAppResult.fields.servicesStarted,
  credentialChanges: StartAppResult.fields.credentialChanges,
});
export type GlobalStartResult = typeof GlobalStartResultSchema.Type;

export type GlobalStartError =
  | import("@lando/sdk/errors").RouteUrlBindingError
  | import("@lando/sdk/errors").CaError
  | import("@lando/sdk/services").FileSystemError
  | Effect.Error<ReturnType<typeof installAndLoadGlobalPlan>>
  | Effect.Error<ReturnType<typeof reconcileGlobalSiblings>>
  | Effect.Error<ReturnType<typeof setupRouter>>
  | ServiceNotReadyError
  | GlobalAppError
  | LoadGlobalPlanError
  | BuildError
  | DebuggerHostUnavailableError
  | GlobalDistConflictError
  | GlobalLandofilePathConflictError
  | GlobalServiceCollisionError
  | PluginManifestError
  | SecretNotFoundError
  | ProviderConfigError
  | ProviderError
  | ProviderUnavailableError
  | ProxyApplyError
  | SecretStoreUnavailableError
  | SecretReferenceInvalidError
  | ToolingExecError;

export type GlobalStartServices =
  | GlobalMutationServices
  | import("@lando/sdk/services").StateStore
  | import("@lando/sdk/services").EnvironmentValueResolver
  | AppPlanner
  | BuildOrchestrator
  | EventService
  | FileSystem
  | GlobalAppService
  | PluginRegistry
  | RuntimeProviderRegistry
  | RouterService;

export const globalStart = Effect.fn("GlobalStart.start")(
  function* (
    options: GlobalStartOptions = {},
  ): Effect.fn.Return<GlobalStartResult, GlobalStartError, GlobalStartServices> {
    const selection = options.services === undefined ? {} : { services: options.services };
    const loaded = options.loaded ?? (yield* installAndLoadGlobalPlan(selection));

    const router = yield* RouterService;
    const initiallySelected = yield* selectGlobalServices({
      commandId: "meta:global:start",
      services: loaded.plan.services,
      requested: options.services,
      expandDependencies: true,
    });
    const available = Object.values(loaded.plan.services);
    const backing = routerBackingServices(loaded.plan, router.id).filter((id) =>
      available.some((service) => service.name === id),
    );
    const close = (ids: ReadonlySet<string>): Set<string> => {
      const selected = includeAvailableDependencies(ids, available);
      return routerEnabled(loaded.plan) && loaded.plan.routes.some((route) => selected.has(route.service))
        ? includeAvailableDependencies([...selected, ...backing], available)
        : selected;
    };
    yield* requireSelectableGlobalRouter(
      loaded.plan,
      close(new Set(initiallySelected.map((service) => String(service.name)))),
    );
    const events = yield* EventService;
    const registry = yield* RuntimeProviderRegistry;
    const selectedProvider = yield* registry.select(loaded.plan.provider);
    const verifyAdmission = yield* captureGlobalStartupAdmission();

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
        yield* verifyAdmission;
        const retained = options.services?.length
          ? yield* reconcileGlobalSiblings(loaded.plan, selectedProvider, {
              selectedIds: initiallySelected.map((service) => String(service.name)),
              close,
            })
          : undefined;
        const { provider, replacement, prior, strictPlan } =
          retained === undefined
            ? yield* prepareGlobalReplacement(loaded.plan, selectedProvider, "start")
            : { ...retained, prior: retained.recordedPlan };
        const selected = new Set(
          retained?.selectedIds ?? initiallySelected.map((service) => String(service.name)),
        );
        // The first check refuses before lifecycle events; sibling reconciliation can join routed services.
        yield* requireSelectableGlobalRouter(loaded.plan, selected);
        const services = available.filter((service) => selected.has(service.name));
        const builds = yield* BuildOrchestrator;
        const applied = yield* applyGlobalServiceGroups(
          loaded.plan,
          {
            provider,
            services,
            ...(prior === undefined ? {} : { previousPlan: prior }),
            ...(strictPlan === undefined ? {} : { volumeBaseline: strictPlan }),
            beforeApply: verifyAdmission,
            ...(replacement === undefined ? {} : { replacement }),
            ...(options.preparedOverlays === undefined ? {} : { preparedOverlays: options.preparedOverlays }),
            ...(retained === undefined
              ? {}
              : {
                  recordedPlan: retained.recordedPlan,
                  recordedDisabledIds: retained.disabledIds,
                  bindings: retained.bindings,
                  removals: retained.removals,
                  exclusive: retained.joinedIds,
                }),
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
          beforeRoutes: verifyAdmission,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        const planOrder = new Map(Object.keys(loaded.plan.services).map((id, index) => [id, index]));
        const servicesStarted = [
          ...startedServices(
            yield* collectObservedConnections(outcome.builtPlan, outcome.ready),
            outcome.changes,
            applied.artifacts,
          ),
        ].sort((left, right) => (planOrder.get(left.name) ?? 0) - (planOrder.get(right.name) ?? 0));
        return {
          app: loaded.plan.name,
          servicesStarted,
          ...(applied.credentialChanges === undefined
            ? {}
            : { credentialChanges: applied.credentialChanges }),
        };
      }),
    );
  },
  (effect, _options: GlobalStartOptions = {}) => withGlobalMutation(withArtifactOutcomes(effect)),
);
