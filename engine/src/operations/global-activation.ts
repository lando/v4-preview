import type { AppPlan } from "@lando/sdk/schema";
import { RouterService, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { routerEnabled } from "../config/router-config.ts";
import { routerBackingServices } from "../global-app/routing.ts";
import {
  type VerifyGlobalStorage,
  loadGlobalActivation,
  withGlobalActivationStorage,
} from "../global-app/startup-admission.ts";
import { prepareDebuggerOverlay } from "../subsystems/start-overlay-registry.ts";
import { includeAvailableDependencies, selectGlobalServices } from "./global-common.ts";
import { requireSelectableGlobalRouter } from "./global-consumer-admission.ts";
import { prepareGlobalReplacement, reconcileGlobalSiblings } from "./global-retained-plan.ts";

const admitted: unique symbol = Symbol("global activation");

// Unlike ensure, explicit commands publish routes. Check the full selection before
// lifecycle hooks or a restart halt, and check again if reconciliation adds siblings.
const admitExplicit = Effect.fn("GlobalApp.admitExplicit")(function* <E>(
  requested: readonly string[] | undefined,
  select: (plan: AppPlan) => Effect.Effect<readonly string[], E>,
) {
  const router = yield* RouterService;
  const admitPlan = Effect.fnUntraced(function* (plan: AppPlan) {
    const selectedIds = yield* select(plan);
    const available = Object.values(plan.services);
    const backing = routerBackingServices(plan, router.id).filter((id) =>
      available.some((service) => service.name === id),
    );
    const close = (ids: ReadonlySet<string>): Set<string> => {
      const selected = includeAvailableDependencies(ids, available);
      return routerEnabled(plan) && plan.routes.some((route) => selected.has(route.service))
        ? includeAvailableDependencies([...selected, ...backing], available)
        : selected;
    };
    yield* requireSelectableGlobalRouter(plan, close(new Set(selectedIds)));
    return { selectedIds, close, available };
  });
  const activation = yield* loadGlobalActivation(requested, (plan) => admitPlan(plan).pipe(Effect.as(true)));
  return { ...activation, router, ...(yield* admitPlan(activation.loaded.plan)) };
});

export const admitGlobalStart = Effect.fn("GlobalApp.admitStart")(function* (
  options:
    | { readonly operation: "start"; readonly services?: readonly string[] }
    | { readonly operation: "restart" },
) {
  const requested = options.operation === "start" ? options.services : undefined;
  const { loaded, router, selectProvider, verifyAdmission, selectedIds, close, available } =
    yield* admitExplicit(requested, (plan) =>
      selectGlobalServices({
        commandId: "meta:global:start",
        services: plan.services,
        requested,
        expandDependencies: true,
      }).pipe(Effect.map((services) => services.map((service) => String(service.name)))),
    );
  const selectedProvider = yield* selectProvider;
  const prepare = Effect.gen(function* () {
    yield* verifyAdmission;
    const retained = requested?.length
      ? yield* reconcileGlobalSiblings(loaded.plan, selectedProvider, {
          selectedIds,
          close,
        })
      : undefined;
    const { provider, replacement, prior, strictPlan } =
      retained === undefined
        ? yield* prepareGlobalReplacement(loaded.plan, selectedProvider, "start")
        : { ...retained, prior: retained.recordedPlan };
    const selected = new Set(retained?.selectedIds ?? selectedIds);
    if (retained !== undefined) yield* requireSelectableGlobalRouter(loaded.plan, selected);
    const services = available.filter((service) => selected.has(service.name));

    return { provider, replacement, prior, strictPlan, services, retained };
  });
  const activate = <A, E, R>(body: (verifyStorage: VerifyGlobalStorage) => Effect.Effect<A, E, R>) =>
    verifyAdmission.pipe(
      Effect.andThen(
        withGlobalActivationStorage(
          loaded.plan,
          { provider: selectedProvider, intent: selectedIds.length > 0 ? "activate" : "observe" },
          body,
        ),
      ),
    );
  return { [admitted]: true as const, loaded, router, verifyAdmission, prepare, activate };
});

export type AdmittedGlobalStart = Effect.Success<ReturnType<typeof admitGlobalStart>>;

export const admitGlobalRebuild = Effect.fn("GlobalApp.admitRebuild")(function* () {
  const { loaded, router, verifyAdmission, available, selectProvider } = yield* admitExplicit(
    undefined,
    (plan) => Effect.succeed(Object.keys(plan.services)),
  );
  // Empty rebuilds with no prior realization only withdraw routes.
  const prepare = Effect.fnUntraced(function* (provider: RuntimeProviderShape) {
    const preparedOverlays = yield* prepareDebuggerOverlay(loaded.plan);
    const replacement = yield* prepareGlobalReplacement(loaded.plan, provider, "rebuild");
    return { ...replacement, preparedOverlays };
  });
  return { loaded, router, services: available, verifyAdmission, selectProvider, prepare };
});
