import type { LoadGlobalPlanError, installAndLoadGlobalPlan } from "@lando/engine/global-app/catalog";
import { type GlobalMutationServices, withGlobalMutation } from "@lando/engine/global-app/placement";
import {
  appliedGlobalRouterStartupPlan,
  recordGlobalRouterStartupPlan,
} from "@lando/engine/global-app/routing";
import { completeStartup } from "@lando/engine/lifecycle/startup-completion";
import { collectObservedConnections, startedServices } from "@lando/engine/operations/connection-collector";
import type { reconcileGlobalSiblings } from "@lando/engine/operations/global-retained-plan";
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
  type RouterService,
  type RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import type { setupRouter } from "../lifecycle/routes.ts";
import { registerPlanRedaction } from "../services/plan-redaction.ts";
import type { PreparedDebuggerOverlay } from "../subsystems/start-overlay-registry.ts";
import { type AdmittedGlobalStart, admitGlobalStart } from "./global-activation.ts";
import { globalAppRef, withGlobalLifecycleEvents } from "./global-common";

const now = () => DateTime.nowUnsafe();

export interface GlobalStartOptions {
  readonly services?: ReadonlyArray<string>;
  readonly signal?: AbortSignal;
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
  | Effect.Error<ReturnType<typeof installAndLoadGlobalPlan<never, never>>>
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
    const admission = yield* admitGlobalStart({ ...options, operation: "start" });
    return yield* admission.activate(() => launchGlobalStart(admission, options.signal));
  },
  (effect, _options: GlobalStartOptions = {}) => withGlobalMutation(effect),
);

export const launchGlobalStart: (
  admission: AdmittedGlobalStart,
  signal?: AbortSignal,
  preparedOverlays?: PreparedDebuggerOverlay,
) => Effect.Effect<GlobalStartResult, GlobalStartError, GlobalStartServices> = Effect.fn(
  "GlobalStart.launch",
)(
  function* (
    admission: AdmittedGlobalStart,
    signal?: AbortSignal,
    preparedOverlays?: PreparedDebuggerOverlay,
  ) {
    const { loaded, router, verifyAdmission } = admission;
    const events = yield* EventService;
    yield* registerPlanRedaction(loaded.plan);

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
        const { provider, replacement, prior, strictPlan, services, retained } = yield* admission.prepare;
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
            ...(preparedOverlays === undefined ? {} : { preparedOverlays }),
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
              ...(signal === undefined ? {} : { signal }),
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
          ...(signal === undefined ? {} : { signal }),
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
  (effect, _admission: AdmittedGlobalStart, _signal?: AbortSignal) => withArtifactOutcomes(effect),
);
