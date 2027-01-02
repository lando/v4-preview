import type { InfoAppOptions, InfoAppResult, InfoAppError as SdkInfoAppError } from "@lando/sdk/app";
import type { ComposeKeyRejectedError, LandofileLoadExpressionError } from "@lando/sdk/errors";
import type { AppPlan, AppPlanBase, AppliedAppPlan, LoadScopedLandofile } from "@lando/sdk/schema";
import {
  type AppPlanner,
  type ConfigService,
  LandofileService,
  type RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect } from "effect";

import { resolveAgentEnvAudit } from "../config/agent-env-policy.ts";
import {
  type ResolvedAppTarget,
  loadUserLandofileAt,
  planExistingApp,
  planLoadedApp,
} from "../landofile/app-resolution.ts";
import { observedAppPlan } from "../providers/app-placement.ts";
import { infoLeftovers, selectInfoProvider, unnamedInfoLeftovers } from "./info-leftovers.ts";
import {
  type InfoForPlanOptions,
  type InfoObservations,
  observeInfoForPlan,
} from "./info-plan-observation.ts";
import { resolveInfoTarget } from "./info-target.ts";
import { infoPages } from "./pages.ts";
import { selectInfoPlan } from "./service-selection.ts";

export type InfoAppError = SdkInfoAppError | ComposeKeyRejectedError | LandofileLoadExpressionError;
export type { InfoAppOptions, InfoAppResult, InfoAppService } from "@lando/sdk/app";
export type { InfoObservations } from "./info-plan-observation.ts";

type InfoAppServices = AppPlanner | ConfigService | LandofileService | RuntimeProviderRegistry;

// Requires only RuntimeProviderRegistry (no LandofileService/AppPlanner) so
// out-of-band plan resolvers (global-app commands) reuse this without pulling
// user-Landofile resolution into their bootstrap layer.
export const infoForPlan = (
  plan: AppPlanBase,
  completionPlan: AppPlanBase = plan,
  options: InfoForPlanOptions = {},
): Effect.Effect<InfoAppResult, InfoAppError, RuntimeProviderRegistry> =>
  observeInfoForPlan(plan, completionPlan, options).pipe(Effect.map(({ result }) => result));

export const infoApp = (
  options?: InfoAppOptions,
  target?: ResolvedAppTarget,
): Effect.Effect<InfoAppResult, InfoAppError, InfoAppServices> =>
  infoAppWithObservations(options, target).pipe(Effect.map(({ result }) => result));

/** `infoApp` plus which services its inspection pass saw exit, for callers that must not infer it. */
export const infoAppWithObservations = Effect.fn("AppOperation.info")(function* (
  options?: InfoAppOptions,
  target?: ResolvedAppTarget,
): Effect.fn.Return<InfoObservations, InfoAppError, InfoAppServices> {
  const landofileService = yield* LandofileService;

  let plan: AppPlan | AppliedAppPlan;
  let desiredPlan: AppPlan | undefined;
  let landofile: LoadScopedLandofile | undefined;
  const resolution = target === undefined ? yield* resolveInfoTarget : undefined;
  const observedTarget = target ?? resolution?.target;
  if (observedTarget !== undefined) {
    plan = observedTarget.plan;
    desiredPlan = observedTarget.phase === "applied" ? undefined : observedTarget.plan;
    if (options?.deep === true) {
      landofile =
        observedTarget.landofile ?? (yield* loadUserLandofileAt(landofileService, observedTarget.root));
    } else if (target === undefined) {
      // An applied plan carries its recorded name; the Landofile names the app now, when it loads.
      landofile =
        observedTarget.landofile ??
        (yield* loadUserLandofileAt(landofileService, observedTarget.root).pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        ));
    }
  } else {
    landofile = resolution?.landofile;
    if (landofile === undefined) ({ plan, landofile } = yield* planExistingApp);
    else plan = yield* planLoadedApp(landofile, { capabilities: "available", purpose: "existing" });
    desiredPlan = plan;
  }

  const resolvedApplied =
    resolution === undefined
      ? undefined
      : (resolution.target?.plan ?? (resolution.exact && resolution.root === plan.root ? null : undefined));
  const observedPlan =
    resolvedApplied === undefined ? yield* observedAppPlan(plan, true) : (resolvedApplied ?? plan);
  // Info shows the desired plan when this invocation has one; otherwise it replans the current
  // Landofile, and reports no desired policy when that Landofile cannot plan.
  const desired: AppPlan | null =
    desiredPlan ??
    (landofile === undefined
      ? null
      : yield* planLoadedApp(landofile, { capabilities: "available", purpose: "existing" }).pipe(
          Effect.catch(() => Effect.succeed(null)),
        ));
  const desiredOnly = new Set(
    Object.keys(desired?.services ?? {}).filter((name) => !Object.hasOwn(observedPlan.services, name)),
  );
  const removedFromLandofile = new Set(
    desired === null
      ? []
      : Object.keys(observedPlan.services).filter((name) => !Object.hasOwn(desired.services, name)),
  );
  const { primaryService: _appliedPrimary, ...observedFields } = observedPlan;
  // Exec, tooling, and events target the desired election, so info reports that one.
  const primaryService = desired === null ? observedPlan.primaryService : desired.primaryService;
  const combined: AppPlanBase = {
    ...observedFields,
    ...(primaryService === undefined ? {} : { primaryService }),
    services:
      desiredOnly.size === 0 ? observedPlan.services : { ...desired?.services, ...observedPlan.services },
  };
  const requested = options?.services ?? [];
  // Only a name outside both plans needs the containers listed before it can be accepted.
  const provider = requested.some((name) => !Object.hasOwn(combined.services, name))
    ? yield* selectInfoProvider(combined, "user")
    : undefined;
  const named = provider === undefined ? [] : yield* infoLeftovers(combined, provider);
  const selectedPlan = yield* selectInfoPlan(
    combined,
    requested,
    named.map(({ service }) => service),
  );
  const observed = yield* observeInfoForPlan(selectedPlan, combined, {
    plannedPolicy: desired,
    // A scratch app goes by its id; its copied Landofile still carries the source app's name, or none.
    appName: observedTarget?.app.kind === "scratch" ? plan.name : (landofile?.document.name ?? plan.name),
    desiredOnly,
    removedFromLandofile,
    requested: options?.services,
    provider,
    leftovers: (observing) =>
      requested.length === 0
        ? unnamedInfoLeftovers(combined, observing)
        : Effect.succeed(named.filter(({ service }) => requested.includes(service))),
    ...(resolvedApplied === undefined ? {} : { resolvedApplied }),
    ...(options?.createConfig === true ? { createConfig: { desired } } : {}),
  });
  // An unreadable record hides which pages `lando open` has, so the planned ones would mislead.
  const pages =
    observed.result.appliedStateIssue === undefined
      ? yield* infoPages(observedPlan, observed.result.services, requested)
      : [];
  if (pages.length === 0 && options?.deep !== true) return observed;
  return {
    ...observed,
    result: {
      ...observed.result,
      ...(pages.length === 0 ? {} : { pages }),
      ...(options?.deep === true
        ? { agentEnv: yield* resolveAgentEnvAudit(landofile?.document.agentEnv, process.env) }
        : {}),
    },
  };
});
