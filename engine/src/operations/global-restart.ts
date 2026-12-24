import { installAndLoadGlobalPlan, loadGlobalPlan } from "@lando/engine/global-app/catalog";
import {
  type GlobalMutationServices,
  globalCreateProviderId,
  withGlobalMutation,
} from "@lando/engine/global-app/placement";
import { recordGlobalRoutePublication } from "@lando/engine/global-app/reconciliation";
import {
  GlobalRoutePublicationRecorder,
  type GlobalRouterStartupPlan,
  revalidateAppliedGlobalRouterStartup,
  withGlobalRouterStartupPlanObserver,
} from "@lando/engine/global-app/routing";
import { hasDebuggerConsumer } from "@lando/engine/subsystems/debugger-host";
import type { ProxyError, ProxySetupError, RouterWatcherError } from "@lando/sdk/errors";
import type { RouterService } from "@lando/sdk/services";
import { Effect, Ref } from "effect";
import { StartAfterStop } from "../lifecycle/interrupted-restores.ts";
import { prepareDebuggerOverlay } from "../subsystems/start-overlay-registry.ts";
import { requireSelectableGlobalRouter } from "./global-consumer-admission";

import {
  type GlobalStartError,
  type GlobalStartResult,
  GlobalStartResultSchema,
  type GlobalStartServices,
  globalStart,
} from "./global-start";
import { type GlobalStopError, type GlobalStopServices, haltGlobalRuntime } from "./global-stop";

export interface GlobalRestartOptions {
  readonly signal?: AbortSignal;
}

export type GlobalRestartResult = GlobalStartResult;
export const GlobalRestartResultSchema = GlobalStartResultSchema;

export type GlobalRestartError =
  | GlobalStartError
  | GlobalStopError
  | ProxyError
  | ProxySetupError
  | RouterWatcherError;
export type GlobalRestartServices =
  | GlobalMutationServices
  | GlobalStartServices
  | GlobalStopServices
  | RouterService;

export const globalRestart = Effect.fn("GlobalRestart.restart")(
  function* (
    options: GlobalRestartOptions = {},
  ): Effect.fn.Return<GlobalRestartResult, GlobalRestartError, GlobalRestartServices> {
    // A placement mismatch would only surface in the start phase; refuse before stopping the router.
    yield* globalCreateProviderId();
    // Resolve the debugger address before stopping anything so discovery failures leave services running.
    const current = yield* loadGlobalPlan({ purpose: "create" });
    const preparedOverlays =
      current.materialized && hasDebuggerConsumer(current.plan)
        ? yield* prepareDebuggerOverlay(current.plan)
        : undefined;
    // Install the plan start will apply before stopping, so a restart whose routes need an
    // unselectable router refuses while every global service is still running.
    const loaded = yield* installAndLoadGlobalPlan();
    yield* requireSelectableGlobalRouter(
      loaded.plan,
      new Set(Object.values(loaded.plan.services).map((service) => String(service.name))),
    );
    const { servicesStopped } = yield* haltGlobalRuntime();
    const appliedPlan = yield* Ref.make<GlobalRouterStartupPlan | undefined>(undefined);
    const revalidateRouter = Effect.flatMap(Ref.get(appliedPlan), revalidateAppliedGlobalRouterStartup);
    const reconciliation =
      yield* Effect.context<Effect.Services<ReturnType<typeof recordGlobalRoutePublication>>>();
    const result = yield* globalStart({
      loaded,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(preparedOverlays === undefined ? {} : { preparedOverlays }),
    }).pipe(
      Effect.provideService(StartAfterStop, servicesStopped.length > 0 ? "lando global:start" : undefined),
      (effect) => withGlobalRouterStartupPlanObserver(effect, (plan) => Ref.set(appliedPlan, plan)),
      Effect.provideService(GlobalRoutePublicationRecorder, (outcome) =>
        recordGlobalRoutePublication(outcome).pipe(Effect.provide(reconciliation)),
      ),
      Effect.tapError((error) =>
        error._tag === "GlobalAppError" && error.operation !== "start"
          ? Effect.void
          : Effect.asVoid(Effect.result(revalidateRouter)),
      ),
    );
    // The router is the reason this command is prescribed as a recovery step,
    // so re-observe its startup here: without it a restart cannot affect the
    // persisted observation doctor keeps reporting.
    yield* revalidateRouter;
    return result;
  },
  (effect, _options: GlobalRestartOptions = {}) => withGlobalMutation(effect),
);
