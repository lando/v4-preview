import { type GlobalMutationServices, withGlobalMutation } from "@lando/engine/global-app/mutation";
import {
  appliedGlobalRouterStartupPlan,
  revalidateAppliedGlobalRouterStartup,
} from "@lando/engine/global-app/router-admission";
import { captureGlobalStartupAdmission } from "@lando/engine/global-app/startup-admission";
import { completeStartup } from "@lando/engine/lifecycle/startup-completion";
import { collectObservedConnections, startedServices } from "@lando/engine/operations/connection-collector";
import { requireSelectableGlobalRouter } from "@lando/engine/operations/global-consumer-admission";
import { installAndLoadGlobalPlan } from "@lando/engine/operations/global-install";
import type { LoadGlobalPlanError } from "@lando/engine/operations/global-plan";
import { withdrawGlobalRoutes } from "@lando/engine/operations/global-routes";
import { applyGlobalServiceGroups } from "@lando/engine/operations/global-service-groups";
import type {
  DebuggerHostUnavailableError,
  GlobalAppError,
  GlobalDistConflictError,
  GlobalLandofilePathConflictError,
  GlobalServiceCollisionError,
  PluginManifestError,
  ProxyApplyError,
  ProxyError,
  ProxySetupError,
  RouterWatcherError,
  SecretNotFoundError,
  SecretReferenceInvalidError,
  SecretStoreUnavailableError,
  ServiceNotReadyError,
  StateStoreError,
} from "@lando/sdk/errors";
import { PostGlobalRebuildEvent, PreGlobalRebuildEvent } from "@lando/sdk/events";
import { StartAppResult, StartedService } from "@lando/sdk/schema";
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
  type RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import { withGlobalRoutePublication } from "../global-app/activation-scope.ts";
import { resolveGlobalPlacement } from "../global-app/placement.ts";
import { selectPreparedProvider } from "../providers/prepared.ts";
import { prepareDebuggerOverlay } from "../subsystems/start-overlay-registry.ts";
import { globalAppRef, withGlobalLifecycleEvents } from "./global-common";

const now = () => DateTime.nowUnsafe();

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

export type GlobalRebuildError =
  | import("@lando/sdk/errors").RouteUrlBindingError
  | import("@lando/sdk/errors").CaError
  | import("@lando/sdk/errors").AppResolveError
  | import("@lando/sdk/errors").AppliedStateVersionError
  | import("@lando/sdk/errors").NoProviderInstalledError
  | import("@lando/sdk/errors").ProviderUnavailableError
  | import("@lando/sdk/services").FileSystemError
  | Effect.Error<ReturnType<typeof installAndLoadGlobalPlan>>
  | ServiceNotReadyError
  | StateStoreError
  | GlobalAppError
  | LoadGlobalPlanError
  | BuildError
  | DebuggerHostUnavailableError
  | GlobalDistConflictError
  | GlobalLandofilePathConflictError
  | GlobalServiceCollisionError
  | PluginManifestError
  | ProxyApplyError
  | ProviderError
  | ProxyError
  | ProxySetupError
  | RouterWatcherError
  | SecretNotFoundError
  | SecretStoreUnavailableError
  | SecretReferenceInvalidError;

export type GlobalRebuildServices =
  | GlobalMutationServices
  | import("@lando/sdk/services").StateStore
  | import("@lando/sdk/services").EnvironmentValueResolver
  | AppPlanner
  | BuildOrchestrator
  | EventService
  | FileSystem
  | GlobalAppService
  | PluginRegistry
  | RouterService
  | RuntimeProviderRegistry;

export const globalRebuild = Effect.fn("GlobalRebuild.rebuild")(
  function* (
    options: GlobalRebuildOptions = {},
  ): Effect.fn.Return<GlobalRebuildResult, GlobalRebuildError, GlobalRebuildServices> {
    const loaded = yield* installAndLoadGlobalPlan();

    const services = Object.values(loaded.plan.services);
    if (services.length === 0) {
      // No service can publish a route, so converge by withdrawing the definition, without router setup.
      const verifyAdmission = yield* captureGlobalStartupAdmission();
      const revalidateRouter = revalidateAppliedGlobalRouterStartup(loaded.plan);
      yield* withGlobalRoutePublication(
        Effect.andThen(verifyAdmission, withdrawGlobalRoutes(yield* RouterService, loaded.plan)),
      ).pipe(Effect.tapError(() => Effect.asVoid(Effect.result(revalidateRouter))));
      yield* revalidateRouter;
      return { app: loaded.plan.name, materialized: true, servicesRebuilt: [] };
    }
    yield* requireSelectableGlobalRouter(
      loaded.plan,
      new Set(services.map((service) => String(service.name))),
    );
    const preparedOverlays = yield* prepareDebuggerOverlay(loaded.plan);

    // Installation already checked the record's engine through `selectGlobalCreateProvider`.
    const { plan: recordedGlobal } = yield* resolveGlobalPlacement();
    const provider = yield* selectPreparedProvider(loaded.plan);
    const events = yield* EventService;
    const builder = yield* BuildOrchestrator;
    const verifyAdmission = yield* captureGlobalStartupAdmission();

    const { builtPlan, servicesRebuilt, credentialChanges } = yield* withGlobalLifecycleEvents(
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
        post: ({ builtPlan, servicesRebuilt }) =>
          events.publish(
            PostGlobalRebuildEvent.make({
              scope: "global",
              app: globalAppRef(loaded.plan),
              plan: loaded.plan,
              services: servicesRebuilt.map((service) => service.name),
              timestamp: now(),
            }),
          ),
      },
      Effect.gen(function* () {
        yield* verifyAdmission;
        yield* provider.bringDown(
          { app: loaded.plan.id, plan: loaded.plan },
          { containers: "remove", volumes: false, removeState: false },
        );

        const applied = yield* applyGlobalServiceGroups(
          loaded.plan,
          {
            provider,
            services,
            ...(recordedGlobal === undefined ? {} : { volumeBaseline: recordedGlobal }),
            beforeApply: verifyAdmission,
            preparedOverlays,
            options: {
              reconcile: true,
              // A global rebuild destroys and re-applies every global service, so the record it
              // leaves names the whole global app.
              complete: true,
              ...(options.signal === undefined ? {} : { signal: options.signal }),
            },
          },
          (plan) => builder.build(plan, { refresh: true }),
        );
        const router = yield* RouterService;
        const revalidateRouter = revalidateAppliedGlobalRouterStartup(
          appliedGlobalRouterStartupPlan(loaded.plan, applied.services),
        );
        const outcome = yield* completeStartup({
          policy: "global-groups",
          operation: "rebuild",
          provider,
          router,
          outcome: applied,
          beforeRoutes: verifyAdmission,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }).pipe(Effect.tapError(() => Effect.asVoid(Effect.result(revalidateRouter))));
        const { builtPlan } = outcome;
        // Re-observe the router before the post event: a rebuild that leaves the
        // router's startup observation broken has not finished rebuilding.
        yield* revalidateRouter;
        const servicesRebuilt = startedServices(
          yield* collectObservedConnections(builtPlan, outcome.ready),
          applied.changes,
        );

        return { builtPlan, servicesRebuilt, credentialChanges: applied.credentialChanges };
      }),
    );
    return {
      app: builtPlan.name,
      materialized: true,
      servicesRebuilt,
      ...(credentialChanges === undefined ? {} : { credentialChanges }),
    };
  },
  (effect, _options: GlobalRebuildOptions = {}) => withGlobalMutation(effect),
);
