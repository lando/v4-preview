import { type GlobalMutationServices, withGlobalMutation } from "@lando/engine/global-app/placement";
import { recordGlobalRoutePublication } from "@lando/engine/global-app/reconciliation";
import {
  GlobalRoutePublicationRecorder,
  type GlobalRouterStartupPlan,
  revalidateAppliedGlobalRouterStartup,
  withGlobalRouterStartupPlanObserver,
} from "@lando/engine/global-app/routing";
import type { ProxyError } from "@lando/sdk/errors";
import type { RouterService } from "@lando/sdk/services";
import { Effect, Ref } from "effect";
import type { VerifyGlobalStorage } from "../global-app/startup-admission.ts";
import { StartAfterStop } from "../lifecycle/interrupted-restores.ts";
import { prepareDebuggerOverlay } from "../subsystems/start-overlay-registry.ts";
import { type AdmittedGlobalStart, admitGlobalStart } from "./global-activation.ts";
import {
  type GlobalStartError,
  type GlobalStartResult,
  GlobalStartResultSchema,
  type GlobalStartServices,
  launchGlobalStart,
} from "./global-start";
import { type GlobalStopError, type GlobalStopServices, haltGlobalRuntime } from "./global-stop";

export interface GlobalRestartOptions {
  readonly signal?: AbortSignal;
}

export type GlobalRestartResult = GlobalStartResult;
export const GlobalRestartResultSchema = GlobalStartResultSchema;

export type GlobalRestartError = GlobalStartError | GlobalStopError | ProxyError;
export type GlobalRestartServices =
  | GlobalMutationServices
  | GlobalStartServices
  | GlobalStopServices
  | RouterService;

const restartGlobalRuntime = Effect.fnUntraced(function* (
  admission: AdmittedGlobalStart,
  options: GlobalRestartOptions,
  verifyStorage: VerifyGlobalStorage,
) {
  // Resolve the regenerated plan before halt, including newly enabled debugger consumers.
  const preparedOverlays = yield* prepareDebuggerOverlay(admission.loaded.plan);
  const { servicesStopped } = yield* haltGlobalRuntime(admission);
  // A post-stop hook may have changed policy. Do not start a new event bracket for a stale plan.
  yield* admission.verifyAdmission;
  yield* verifyStorage;
  const appliedPlan = yield* Ref.make<GlobalRouterStartupPlan | undefined>(undefined);
  const revalidateRouter = Effect.flatMap(Ref.get(appliedPlan), revalidateAppliedGlobalRouterStartup);
  const reconciliation =
    yield* Effect.context<Effect.Services<ReturnType<typeof recordGlobalRoutePublication>>>();
  const result = yield* launchGlobalStart(admission, options.signal, preparedOverlays).pipe(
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
});

export const globalRestart = Effect.fn("GlobalRestart.restart")(
  function* (
    options: GlobalRestartOptions = {},
  ): Effect.fn.Return<GlobalRestartResult, GlobalRestartError, GlobalRestartServices> {
    const admission = yield* admitGlobalStart({ operation: "restart" });
    return yield* admission.activate((verifyStorage) =>
      restartGlobalRuntime(admission, options, verifyStorage),
    );
  },
  (effect, _options: GlobalRestartOptions = {}) => withGlobalMutation(effect),
);
