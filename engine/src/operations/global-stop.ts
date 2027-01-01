import { type GlobalMutationServices, withGlobalMutation } from "@lando/engine/global-app/placement";
import { recordGlobalRouteCleanup } from "@lando/engine/global-app/reconciliation";
import {
  executeGlobalStopSelection,
  executeGlobalTeardown,
  globalTeardownAppRef,
  resolveGlobalStopSelection,
  resolveGlobalTeardown,
} from "@lando/engine/operations/global-teardown";

import { type EventError, GlobalAppError, type ProxyError } from "@lando/sdk/errors";

import { PostGlobalStopEvent, PreGlobalStopEvent } from "@lando/sdk/events";
import {
  AbsolutePath,
  ContainerBringDownReceipt,
  type ProviderId,
  StopAppOutcome,
  StopAppResult,
} from "@lando/sdk/schema";
import { EventService, FileSystem, GlobalAppService, RouterService } from "@lando/sdk/services";
import { DateTime, Effect, Layer, Schema } from "effect";
import { makeGlobalAppServiceForRoot } from "../global-app/service.ts";
import { routeOwnerFromGlobalTeardown } from "../lifecycle/route-owner.ts";
import { type RouteWithdrawal, withdrawOwnerRoutes } from "../lifecycle/route-withdrawal.ts";
import { CertificateAuthorityResolver } from "../plugins/certificate-authority-resolver.ts";
import { TeardownProvider } from "../providers/app-placement.ts";
import { unavailableRouterReason } from "../subsystems/proxy/api.ts";
import * as DeferredCertificateAuthority from "../subsystems/proxy/deferred-certificate-authority.ts";
import { RouterServiceRegistry, layerSelected } from "../subsystems/proxy/registry.ts";
import { canonicalMissingAppRoot } from "./app-mutation-lock.ts";
import type { AdmittedGlobalStart } from "./global-activation.ts";
import { withGlobalLifecycleEvents } from "./global-common";
import { withShutdownObservations } from "./shutdown-observations.ts";

const now = () => DateTime.nowUnsafe();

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
export type GlobalStopOptions = {
  readonly services?: ReadonlyArray<string>;
  readonly target?: { readonly root: AbsolutePath; readonly providerId: ProviderId };
  readonly triggeredBy?: typeof PreGlobalStopEvent.Type.triggeredBy;
};

export type GlobalStopError =
  | Effect.Error<ReturnType<typeof resolveGlobalTeardown>>
  | Effect.Error<ReturnType<typeof executeGlobalTeardown>>
  | Effect.Error<ReturnType<typeof resolveGlobalStopSelection>>
  | Effect.Error<ReturnType<typeof executeGlobalStopSelection>>
  | import("@lando/sdk/errors").GlobalAppError
  | EventError
  | ProxyError;

export type GlobalStopServices =
  | GlobalMutationServices
  | Effect.Services<ReturnType<typeof resolveGlobalTeardown>>
  | Effect.Services<ReturnType<typeof executeGlobalTeardown>>
  | Effect.Services<ReturnType<typeof resolveGlobalStopSelection>>
  | Effect.Services<ReturnType<typeof executeGlobalStopSelection>>
  | Effect.Services<ReturnType<typeof recordGlobalRouteCleanup>>
  | EventService
  | RouterService;

const stopGlobal = Effect.fn("GlobalStop.stop")(
  function* (
    options: GlobalStopOptions,
    restart?: AdmittedGlobalStart,
  ): Effect.fn.Return<GlobalStopResult, GlobalStopError, GlobalStopServices> {
    const intent = restart === undefined ? "stop" : "halt";
    const loaded = yield* resolveGlobalTeardown();
    if (loaded.evidence.kind === "absent") {
      if (intent === "stop" && !options.services?.length) {
        const withdrawal = yield* withdrawOwnerRoutes(routeOwnerFromGlobalTeardown(loaded));
        // A skipped withdrawal proves nothing, so route obligations stay pending.
        if (withdrawal.kind === "withdrawn") yield* recordGlobalRouteCleanup();
      }
      return {
        app: "global",
        outcome: "unchanged",
        materialized: loaded.materialized,
        servicesStopped: [],
        containers: [],
      };
    }
    const selection = options.services?.length
      ? yield* resolveGlobalStopSelection(loaded, options.services)
      : undefined;
    if (selection?.services.length === 0) {
      yield* executeGlobalStopSelection(loaded, selection);
      return {
        app: "global",
        outcome: "unchanged",
        materialized: loaded.materialized,
        servicesStopped: [],
        containers: [],
      };
    }
    const events = yield* EventService;
    const app = globalTeardownAppRef(loaded);

    return yield* withGlobalLifecycleEvents(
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
        post: () =>
          events.publish(
            PostGlobalStopEvent.make({
              scope: "global",
              app,
              timestamp: now(),
            }),
          ),
      },
      Effect.gen(function* () {
        if (restart !== undefined) yield* restart.verifyAdmission;
        const receipt: Effect.Success<
          ReturnType<typeof executeGlobalTeardown | typeof executeGlobalStopSelection>
        > & { readonly routes?: RouteWithdrawal["kind"] } =
          selection === undefined
            ? yield* executeGlobalTeardown(loaded, { intent })
            : yield* executeGlobalStopSelection(loaded, selection);
        if (selection === undefined && intent === "stop") {
          // An idle teardown already withdrew routes; withdrawing again would repeat its warning.
          const withdrawal =
            receipt.routes ?? (yield* withdrawOwnerRoutes(routeOwnerFromGlobalTeardown(loaded))).kind;
          // Stop keeps containers, so it proves route cleanup only: pending container removals stay
          // pending for a later destroy, and a skipped withdrawal proves nothing at all.
          if (withdrawal === "withdrawn") yield* recordGlobalRouteCleanup();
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
        );
      }),
    );
  },
  (effect, options: GlobalStopOptions = {}) =>
    Effect.gen(function* () {
      if (options.target === undefined) return yield* withGlobalMutation(effect);
      // Scope every teardown read, receipt and coordinator to discovery, not current configuration.
      const root = AbsolutePath.make(yield* canonicalMissingAppRoot(options.target.root));
      const configuredRoot = yield* canonicalMissingAppRoot((yield* (yield* GlobalAppService).paths).root);
      const fileSystem = yield* FileSystem;
      const targeted = GlobalAppService.of({
        ...makeGlobalAppServiceForRoot(Effect.succeed(root), fileSystem),
        providerId: Effect.succeed(options.target.providerId),
      });
      const targetedWork =
        configuredRoot === root
          ? effect
          : Effect.gen(function* () {
              const routers = yield* Effect.serviceOption(RouterServiceRegistry);
              const authorities = yield* Effect.serviceOption(CertificateAuthorityResolver);
              if (routers._tag === "None" || authorities._tag === "None")
                return yield* Effect.fail(
                  new GlobalAppError({
                    operation: "target-router",
                    message: "The router cannot be safely rebound to the discovered global root.",
                    remediation:
                      "Run the command with that installation's roots, or provide router and certificate-authority registries in the embedded runtime.",
                  }),
                );
              const current = yield* RouterService;
              // Reselect under the discovered root so an unavailable router's withdrawal through
              // installed routers targets that root, not the configured one captured at bootstrap.
              // Fresh: the runtime memoizes the bootstrap build, which is bound to the configured root.
              if (unavailableRouterReason(current) !== undefined)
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
              const selected = yield* routers.value.select({ explicit: current.id });
              const authority = DeferredCertificateAuthority.layer.pipe(
                Layer.provide(Layer.succeed(CertificateAuthorityResolver, authorities.value)),
              );
              // Fresh: the runtime memoizes this registration's bootstrap build, bound to the configured root.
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

export const globalStop = (options: GlobalStopOptions = {}) => stopGlobal(options);

export const haltGlobalRuntime = (restart: AdmittedGlobalStart) => stopGlobal({}, restart);
