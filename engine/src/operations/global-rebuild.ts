import { type LoadGlobalPlanError, installAndLoadGlobalPlan } from "@lando/engine/global-app/catalog";
import {
  type GlobalMutationServices,
  resolveGlobalPlacement,
  withGlobalMutation,
} from "@lando/engine/global-app/placement";
import {
  appliedGlobalRouterStartupPlan,
  revalidateAppliedGlobalRouterStartup,
  withdrawGlobalRoutes,
} from "@lando/engine/global-app/routing";
import { captureGlobalStartupAdmission } from "@lando/engine/global-app/startup-admission";
import { completeStartup } from "@lando/engine/lifecycle/startup-completion";
import { collectObservedConnections, startedServices } from "@lando/engine/operations/connection-collector";
import { requireSelectableGlobalRouter } from "@lando/engine/operations/global-consumer-admission";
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
  SecretNotFoundError,
  SecretReferenceInvalidError,
  SecretStoreUnavailableError,
  ServiceNotReadyError,
  StateStoreError,
} from "@lando/sdk/errors";
import { PostGlobalRebuildEvent, PreGlobalRebuildEvent } from "@lando/sdk/events";
import { AbsolutePath, AppId, ProviderId, StartAppResult, StartedService } from "@lando/sdk/schema";
import {
  type AppPlanner,
  type BuildError,
  BuildOrchestrator,
  EventService,
  type FileSystem,
  GlobalAppService,
  type PluginRegistry,
  type ProviderError,
  RouterService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import { withGlobalRoutePublication } from "../global-app/activation-scope.ts";
import { StartAfterStop } from "../lifecycle/interrupted-restores.ts";
import type { setupRouter } from "../lifecycle/routes.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { liveInventoryObservable, observeRuntime } from "../providers/runtime-observation.ts";
import { withArtifactOutcomes } from "../services/build-artifact-outcomes.ts";
import { prepareDebuggerOverlay } from "../subsystems/start-overlay-registry.ts";
import { canonicalMissingAppRoot } from "./app-mutation-lock.ts";
import { currentDataRoot } from "./data-root-scope.ts";
import { globalAppRef, withGlobalLifecycleEvents } from "./global-common";
import { prepareGlobalRebuildRecord, tearDownGlobalRealization } from "./global-rebuild-record.ts";
import { prepareGlobalReplacement, retireGlobalReplacement } from "./global-retained-plan.ts";
import { actionableContainers } from "./owned-containers.ts";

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
  | Effect.Error<ReturnType<typeof prepareGlobalReplacement>>
  | Effect.Error<ReturnType<typeof setupRouter>>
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

/**
 * The global services whose containers a rebuild would replace, read without changing anything. The
 * record answers for a runtime that is stopped or cannot be observed.
 */
export const globalRebuildTargets = Effect.fn("GlobalRebuild.targets")(function* () {
  const globalApp = yield* GlobalAppService;
  const { plan, realized, desired } = yield* resolveGlobalPlacement();
  const registry = yield* RuntimeProviderRegistry;
  const provider = yield* registry.select(plan ?? realized ?? desired);
  yield* requireOwningEngine(provider, "global", [plan]);
  const recorded = plan?.services ?? {};
  const observation = yield* observeRuntime(provider);
  if (!liveInventoryObservable(observation)) return Object.keys(recorded).sort();
  const root = AbsolutePath.make(yield* canonicalMissingAppRoot((yield* globalApp.paths).root));
  const owner = plan ?? {
    id: AppId.make("global"),
    root,
    provider: ProviderId.make(provider.id),
    identity: { appRoot: root, dataRoot: yield* currentDataRoot },
  };
  const observed = yield* provider.list({ app: owner.id, includeUnplanned: true });
  return [
    ...new Set(actionableContainers(owner, recorded, observed).map(({ service }) => String(service))),
  ].sort();
});

export const globalRebuild = Effect.fn("GlobalRebuild.rebuild")(
  function* (
    options: GlobalRebuildOptions = {},
  ): Effect.fn.Return<GlobalRebuildResult, GlobalRebuildError, GlobalRebuildServices> {
    const loaded = yield* installAndLoadGlobalPlan();

    const services = Object.values(loaded.plan.services);
    if (services.length === 0 && (yield* resolveGlobalPlacement()).plan === undefined) {
      // No global app is recorded and no service is planned, so only withdraw the route definition,
      // without router setup. Unrecorded leftover containers are not looked for here.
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

    const registry = yield* RuntimeProviderRegistry;
    const { provider, prior, replacement, strictPlan } = yield* prepareGlobalReplacement(
      loaded.plan,
      yield* registry.select(loaded.plan),
      "rebuild",
    );
    const { recordedPlan, bindings } = yield* prepareGlobalRebuildRecord(loaded.plan, prior);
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
        post: ({ servicesRebuilt }) =>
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
        const nothingToApply = services.length === 0;
        let stoppedServices = false;
        // A renamed app keeps running until its replacement is built, unless there is nothing to build.
        if (replacement === undefined)
          stoppedServices = yield* tearDownGlobalRealization(provider, prior ?? loaded.plan, loaded.plan, {
            // With no service left to apply, nothing would replace the record.
            removeState: nothingToApply,
          });
        else if (nothingToApply) yield* retireGlobalReplacement(provider, replacement, loaded.plan);

        const applied = yield* applyGlobalServiceGroups(
          loaded.plan,
          {
            provider,
            services,
            recordedPlan,
            bindings,
            ...(replacement === undefined || nothingToApply ? {} : { replacement }),
            ...(strictPlan === undefined ? {} : { volumeBaseline: strictPlan }),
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
        ).pipe(Effect.provideService(StartAfterStop, stoppedServices ? "lando global:start" : undefined));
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
          outcome.changes,
          applied.artifacts,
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
  (effect, _options: GlobalRebuildOptions = {}) => withGlobalMutation(withArtifactOutcomes(effect)),
);
