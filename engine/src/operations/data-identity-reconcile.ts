import { AppDataIdentityError } from "@lando/sdk/errors";
import { type AppPlanBase, planAppIdentity } from "@lando/sdk/schema";
import {
  type AppPlanPurpose,
  AppPlanner,
  type PlanCapabilitySource,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect } from "effect";
import {
  type DesiredAppTarget,
  type ResolvedAppTarget,
  plannedAppTarget,
} from "../landofile/app-resolution.ts";
import { readAppDataIdentity } from "../planner/data-identity.ts";

const isUserAppliedPlan = (plan: AppPlanBase): boolean =>
  plan.id !== "global" && plan.extensions["@lando/core/scratch"] === undefined;

/** Distinct data names carried by same-root user applied plans on any provider. */
const unambiguousAppliedDataName = Effect.fnUntraced(function* (root: AppPlanBase["root"]) {
  const registry = yield* RuntimeProviderRegistry;
  const applied = yield* registry.appliedPlansFor(root);
  const names = new Set(
    applied
      .filter((plan) => isUserAppliedPlan(plan) && planAppIdentity(plan).appRoot === root)
      .map((plan) => plan.identity?.dataName ?? plan.name),
  );
  return names.size === 1 ? [...names][0] : undefined;
});

const dataNameMismatch = (appRoot: AppPlanBase["root"], dataName: string): AppDataIdentityError =>
  new AppDataIdentityError({
    appRoot,
    message: `This folder's data is named "${dataName}", but this request carries a plan without its Landofile, so Lando cannot replan the app under that data name.`,
    remediation: `Start the app from its folder, or pass a target resolved from its Landofile. Its volumes and generated credentials keep the name "${dataName}".`,
  });

/**
 * The data name this folder already has, which a new app name does not change: the durable record,
 * else an unambiguous same-root user applied plan name on any provider.
 */
export const recordedDataName = Effect.fnUntraced(function* (plan: AppPlanBase) {
  const identity = planAppIdentity(plan);
  const record = yield* readAppDataIdentity(identity);
  return record?.name ?? (yield* unambiguousAppliedDataName(identity.appRoot));
});

/**
 * The folder's data name: the recorded one, else the target plan's identity.dataName ?? name.
 */
const resolveDataName = Effect.fnUntraced(function* (target: ResolvedAppTarget) {
  const identity = planAppIdentity(target.plan);
  const dataName =
    (yield* recordedDataName(target.plan)) ?? target.plan.identity?.dataName ?? target.plan.name;
  return {
    appRoot: identity.appRoot,
    dataName,
    named: (target.plan.identity?.dataName ?? target.plan.name) === dataName,
  };
});

/**
 * Under the root mutation lock, before overlays, placement, retirement, preflight, or any mutation:
 * resolve the folder's data name and, when the desired plan is not stamped with it, replan with
 * the explicit dataName. A `live` caller also replans a desired target whose plan was not made
 * against live capabilities. An applied record is never replanned: its target cannot run the
 * authored configuration, so a different data name is refused instead.
 */
export const reconcileAppDataIdentity = Effect.fn("AppDataIdentity.reconcile")(function* (
  target: ResolvedAppTarget,
  options: {
    readonly capabilities: PlanCapabilitySource;
    readonly purpose: AppPlanPurpose;
    readonly readOnly?: boolean;
  },
): Effect.fn.Return<
  ResolvedAppTarget,
  AppDataIdentityError | Effect.Error<ReturnType<typeof reconcileDesiredDataIdentity>>,
  Effect.Services<ReturnType<typeof reconcileDesiredDataIdentity>>
> {
  if (target.app.kind !== "user") return target;
  if (target.phase === "applied") {
    const { appRoot, dataName, named } = yield* resolveDataName(target);
    if (named) return target;
    return yield* Effect.fail(dataNameMismatch(appRoot, dataName));
  }
  return yield* reconcileDesiredDataIdentity(target, options);
});

/** The desired-plan half of {@link reconcileAppDataIdentity}; always yields a desired target. */
export const reconcileDesiredDataIdentity = Effect.fn("AppDataIdentity.reconcileDesired")(function* (
  target: DesiredAppTarget,
  options: {
    readonly capabilities: PlanCapabilitySource;
    readonly purpose: AppPlanPurpose;
    readonly readOnly?: boolean;
  },
) {
  if (target.app.kind !== "user") return target;

  const { appRoot, dataName, named } = yield* resolveDataName(target);
  const placed = options.capabilities !== "live" || target.capabilities === "live";
  const landofile = target.landofile;
  // A plan without its Landofile was planned when it was applied, so only its data name is checked.
  if (named && (placed || landofile === undefined)) return target;

  if (landofile === undefined) return yield* Effect.fail(dataNameMismatch(appRoot, dataName));

  const planner = yield* AppPlanner;
  const plan = yield* planner.plan(landofile, { ...options, kind: "user", dataName });
  const { capabilities: _previous, ...unplaced } = target;
  return {
    ...unplaced,
    ...plannedAppTarget(plan, landofile, {
      capabilities: options.capabilities,
      purpose: options.purpose,
    }),
    app: { ...target.app, id: plan.id, root: plan.root },
  } satisfies DesiredAppTarget;
});
