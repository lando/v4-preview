import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { AppPlacementError, RouteUrlBindingError, ScratchAppError } from "@lando/sdk/errors";
import type { AppPlan, AppPlanBase, RouterConfig } from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  type EnvironmentValueResolverSession,
  RouterService,
  type RouterServiceShape,
  StateStore,
} from "@lando/sdk/services";
import { Effect } from "effect";
import { isAdmissionError } from "../execution/admission.ts";
import { applyActivation } from "../lifecycle/activation-apply.ts";
import { prepareRouteUrlBindings } from "../lifecycle/route-url-bindings.ts";
import type { PreparedCertificates } from "../lifecycle/service-certificates.ts";
import { completeStartup } from "../lifecycle/startup-completion.ts";
import {
  requiresGlobalConsumerAdmission,
  withGlobalConsumerAdmission,
} from "../operations/global-consumer-admission.ts";
import { verifyGlobalConsumerAdmission } from "../operations/global-consumer-lease.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import {
  type PreparedDebuggerOverlay,
  prepareDebuggerOverlay,
  projectDebuggerOverlay,
} from "../subsystems/start-overlay-registry.ts";

export const applyScratchStartup = Effect.fn("ScratchApp.applyStartup")(function* (
  request: {
    readonly id: string;
    readonly plan: AppPlan;
    readonly certificates: PreparedCertificates;
    readonly landofileRouter?: RouterConfig;
    readonly preparedOverlays?: PreparedDebuggerOverlay;
    /** The session a secret check opened, so the apply asks no store twice. */
    readonly environment?: EnvironmentValueResolverSession;
    readonly admitRuntimePlan?: (plan: AppPlan) => Effect.Effect<void, ScratchAppError>;
    readonly admitWorkspacePlan?: (plan: AppPlan) => Effect.Effect<void, ScratchAppError>;
    /** The recorded scratch plan on a restart; a new scratch has none. */
    readonly volumeBaseline?: AppPlanBase;
  },
  services: {
    readonly provider: PreparedRuntimeProvider;
    readonly environmentResolver: typeof EnvironmentValueResolver.Service;
    readonly stateStore: typeof StateStore.Service;
    readonly router: RouterServiceShape;
  },
) {
  const { id, plan } = request;
  const startFailure = (fallback: string) => (cause: { readonly _tag: string }) =>
    isAdmissionError(cause)
      ? cause
      : new ScratchAppError({
          operation: "start",
          message: `Unable to start scratch app ${id}.`,
          cause,
          remediation: causeRemediation(cause) ?? fallback,
        });
  const preparedOverlays = request.preparedOverlays ?? (yield* prepareDebuggerOverlay(plan));
  const runtimePlan = projectDebuggerOverlay(plan, preparedOverlays);
  if (request.admitRuntimePlan !== undefined) yield* request.admitRuntimePlan(runtimePlan);
  const activate = Effect.gen(function* () {
    const routeUrls = yield* prepareRouteUrlBindings({
      plan: runtimePlan,
      routes: runtimePlan.routes,
      router: services.router,
    }).pipe(
      mapFailures((cause) =>
        cause instanceof RouteUrlBindingError
          ? cause
          : new ScratchAppError({
              operation: "start",
              message: cause.message,
              remediation: causeRemediation(cause) ?? "Repair the router and retry scratch startup.",
              cause,
            }),
      ),
    );
    const applied = yield* applyActivation({
      routeUrls,
      provider: services.provider,
      plan: runtimePlan,
      certificates: request.certificates,
      reconcile: false,
      ...(request.environment === undefined ? {} : { environment: request.environment }),
      ...(request.volumeBaseline === undefined ? {} : { volumeBaseline: request.volumeBaseline }),
      beforeApply: verifyGlobalConsumerAdmission,
      ...(request.admitWorkspacePlan === undefined
        ? {}
        : { verifyWorkspaceMounts: request.admitWorkspacePlan }),
    }).pipe(
      Effect.provideService(EnvironmentValueResolver, services.environmentResolver),
      Effect.provideService(StateStore, services.stateStore),
      mapFailures(startFailure("Run `lando doctor`, fix the provider failure, then retry scratch start.")),
    );
    yield* completeStartup({
      policy: "scratch",
      routeUrls,
      provider: services.provider,
      plan: runtimePlan,
      id,
      services: Object.values(runtimePlan.services).map((service) => service.name),
      credentialUnready: applied.credentialUnready,
      router: services.router,
      ...(request.landofileRouter === undefined ? {} : { landofileRouter: request.landofileRouter }),
    }).pipe(
      mapFailures((cause) =>
        // Route publication failures arrive already named as such; only readiness failures remain.
        isAdmissionError(cause) ||
        cause instanceof AppPlacementError ||
        cause instanceof RouteUrlBindingError ||
        cause instanceof ScratchAppError
          ? cause
          : startFailure("Wait for services to become healthy, or run `lando doctor` and retry.")(cause),
      ),
    );
    return applied.credentialChanges;
  });
  if (!requiresGlobalConsumerAdmission(plan)) return yield* activate;
  return yield* withGlobalConsumerAdmission(
    {
      plan,
      ...(request.landofileRouter === undefined ? {} : { landofileRouter: request.landofileRouter }),
    },
    activate,
  ).pipe(
    Effect.provideService(RouterService, services.router),
    mapFailures((cause) =>
      isAdmissionError(cause) ||
      cause instanceof AppPlacementError ||
      cause instanceof ScratchAppError ||
      cause instanceof RouteUrlBindingError
        ? cause
        : new ScratchAppError({
            operation: "start",
            message: `Required global services could not be admitted for scratch app ${id}.`,
            cause,
            remediation:
              causeRemediation(cause) ??
              "Inspect global service policy and restore the required services before retrying scratch startup.",
          }),
    ),
  );
});
