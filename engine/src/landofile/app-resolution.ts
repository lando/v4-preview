import { join } from "node:path";
import {
  type DesiredAppTarget,
  type ResolvedAppTarget,
  type UserAppResolution,
  type UserLandofileError,
  makeUserAppResolution,
  userAppRef,
} from "@lando/landofile/app-resolution";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import { provenanceOf } from "@lando/landofile/provenance";
import { AppResolveError } from "@lando/sdk/errors";
import { AbsolutePath, type AppPlan, type LoadScopedLandofile, planAppIdentity } from "@lando/sdk/schema";
import {
  type AppPlanPurpose,
  AppPlanner,
  LandofileService,
  type PlanCapabilitySource,
} from "@lando/sdk/services";
import { Effect } from "effect";
import { canonicalAppRoot } from "../operations/app-root-identity.ts";
import { HostExecutionDefaults } from "../services/host-execution-context.ts";
import { scopedLandofileRuntimeInputs, withReadOnlyLandofile } from "../services/landofile-live.ts";
import { assertLandoVersionConstraint } from "./version-constraint.ts";

export type {
  DesiredAppTarget,
  ResolvedAppTarget,
  UserLandofileError,
} from "@lando/landofile/app-resolution";
export {
  assertUserAppIdNotReserved,
  userAppRef,
  withResolvedCwd,
  withTargetPlan,
} from "@lando/landofile/app-resolution";
export { assertLandoVersionConstraint } from "./version-constraint.ts";

export const makeEngineUserAppResolution = (inputs: LandofileRuntimeInputs): UserAppResolution =>
  makeUserAppResolution({
    inputs,
    assertVersionConstraint: (landofile, provenance, sourcePath) =>
      assertLandoVersionConstraint(landofile, provenance, {
        ...(sourcePath === undefined ? {} : { sourcePath }),
        ...(inputs.templates.context?.env === undefined ? {} : { env: inputs.templates.context.env }),
      }),
  });

const userAppResolution = (): Effect.Effect<UserAppResolution> =>
  Effect.map(scopedLandofileRuntimeInputs, makeEngineUserAppResolution);

export const loadUserLandofile = Effect.fnUntraced(function* (
  service: Parameters<UserAppResolution["loadUserLandofile"]>[0],
  options?: { readonly env: Readonly<Record<string, string | undefined>> },
): Effect.fn.Return<LoadScopedLandofile, UserLandofileError> {
  const host = yield* HostExecutionDefaults;
  const load = Effect.flatMap(userAppResolution(), (resolution) => resolution.loadUserLandofile(service));
  if (options === undefined) return yield* load;
  return yield* load.pipe(
    Effect.provideService(HostExecutionDefaults, {
      cwd: host?.cwd ?? (yield* discoveryCwd()),
      env: options.env,
      platform: host?.platform ?? process.platform,
    }),
  );
});
export const loadUserLandofileAt: UserAppResolution["loadUserLandofileAt"] = (...args) =>
  Effect.flatMap(userAppResolution(), (resolution) => resolution.loadUserLandofileAt(...args));
export const loadUserLandofileFile = (filePath: string) =>
  Effect.flatMap(scopedLandofileRuntimeInputs, (inputs) =>
    makeEngineUserAppResolution(inputs).loadUserLandofileFile(filePath),
  );
export const loadScratchLandofileFile: UserAppResolution["loadScratchLandofileFile"] = (...args) =>
  Effect.flatMap(scopedLandofileRuntimeInputs, (inputs) =>
    makeEngineUserAppResolution(inputs).loadScratchLandofileFile(...args),
  );

interface PlanLoadedOptions {
  readonly capabilities: PlanCapabilitySource;
  readonly readOnly?: boolean;
  readonly purpose: AppPlanPurpose;
}

export const planLoadedApp = Effect.fnUntraced(function* (
  landofile: LoadScopedLandofile,
  options: PlanLoadedOptions,
) {
  const planner = yield* AppPlanner;
  return yield* planner.plan(landofile, {
    capabilities: options.capabilities,
    purpose: options.purpose,
    ...(options.readOnly === true ? { readOnly: true } : {}),
  });
});

/**
 * A user target for a plan; activation trusts a `live` plan made for creation and replans any
 * other. `purpose` has no default so a plan made for existing containers cannot be handed to
 * activation as one it may create from.
 */
export const plannedAppTarget = (
  plan: AppPlan,
  landofile: LoadScopedLandofile,
  options: { readonly capabilities: PlanCapabilitySource; readonly purpose: AppPlanPurpose },
): DesiredAppTarget => ({
  plan,
  root: plan.root,
  app: userAppRef(plan),
  landofile,
  ...(options.capabilities === "live" && options.purpose === "create"
    ? { capabilities: options.capabilities }
    : {}),
});

const planDesired = Effect.fnUntraced(function* (options: PlanLoadedOptions) {
  const landofile = yield* loadUserLandofile(yield* LandofileService);
  const plan = yield* planLoadedApp(landofile, options);
  return { plan, landofile };
});

/**
 * The current folder's app planned for a command that acts on its existing service containers,
 * such as `exec` or a tooling task: the same plan fields, without the capability refusals that only
 * describe what the provider would have to create. Activation trusts only a plan made for creation,
 * so a step that starts a service from this plan replans it.
 */
export const planExistingApp = planDesired({ capabilities: "available", purpose: "existing" });

export const resolveDesiredAppTarget = (capabilities: PlanCapabilitySource, purpose: AppPlanPurpose) =>
  Effect.map(planDesired({ capabilities, purpose }), ({ plan, landofile }) =>
    plannedAppTarget(plan, landofile, { capabilities, purpose }),
  );
export const resolveDesiredAppTargetReadOnly = (purpose: AppPlanPurpose) =>
  withReadOnlyLandofile(
    Effect.map(planDesired({ capabilities: "available", readOnly: true, purpose }), ({ plan, landofile }) =>
      plannedAppTarget(plan, landofile, { capabilities: "available", purpose }),
    ),
  );

/**
 * Loads the Landofile at exactly `root` and plans it. A Landofile in a parent folder
 * belongs to another app, so a loader that walks upward is refused.
 */
const desiredTargetAtRoot = Effect.fn("AppPlanner.resolveDesiredTargetAtRoot")(function* (
  root: AbsolutePath,
  options: PlanLoadedOptions & { readonly readOnly: boolean },
  source?: ResolvedAppTarget["source"],
) {
  if (source?.kind === "inline")
    return yield* new AppResolveError({
      reason: "mismatch",
      detail: "landofile",
      message: "An inline Landofile cannot be reloaded from this app root.",
      remediation: "Open the app with its Landofile path before managing storage.",
    });
  const file = source === undefined ? undefined : join(root, source.name);
  const landofile =
    file === undefined
      ? yield* loadUserLandofileAt(yield* LandofileService, root)
      : yield* loadUserLandofileFile(file);
  if (file !== undefined && !provenanceOf(landofile)?.documents.some((doc) => doc.file === file))
    return yield* new AppResolveError({
      reason: "mismatch",
      detail: "landofile",
      message: `The selected Landofile ${file} was not loaded.`,
      remediation: "Restore the selected Landofile or reopen the app with its current Landofile path.",
    });
  if (landofile.context.appRoot !== root)
    return yield* Effect.fail(
      new AppResolveError({
        reason: "mismatch",
        detail: "canonical-root",
        message: `The Landofile loaded for ${root} belongs to app root ${landofile.context.appRoot}.`,
        remediation: "Run the command from the app root that owns this Landofile.",
      }),
    );
  const plan = yield* planLoadedApp(landofile, options);
  if (plan.root !== root)
    return yield* Effect.fail(
      new AppResolveError({
        reason: "mismatch",
        detail: "canonical-root",
        message: `The Landofile at ${root} resolves to app root ${plan.root}.`,
        remediation: "Run the command from the app root that owns this Landofile.",
      }),
    );
  return {
    ...plannedAppTarget(plan, landofile, {
      capabilities: options.capabilities,
      purpose: options.purpose,
    }),
    ...(source === undefined ? {} : { source }),
  } satisfies DesiredAppTarget;
});

export const resolveDesiredAppTargetAtRoot = (
  root: AbsolutePath,
  capabilities: PlanCapabilitySource,
  purpose: AppPlanPurpose,
) => desiredTargetAtRoot(root, { capabilities, readOnly: false, purpose });

/** Plans the Landofile at exactly `root` without repairing an unfinished Landofile transaction. */
export const resolveDesiredAppTargetReadOnlyAtRoot = (
  root: AbsolutePath,
  capabilities: PlanCapabilitySource,
  purpose: AppPlanPurpose,
) => withReadOnlyLandofile(desiredTargetAtRoot(root, { capabilities, readOnly: true, purpose }));
/**
 * Reloads the target's own Landofile at its pinned root, never falling back from an explicit source
 * to directory discovery. `readOnly` refuses an unfinished transaction instead of repairing it.
 */
export const reloadAppTarget = (
  target: ResolvedAppTarget,
  options: PlanLoadedOptions & { readonly readOnly: boolean },
) =>
  canonicalAppRoot(planAppIdentity(target.plan).appRoot).pipe(
    Effect.flatMap((root) => {
      const reload = desiredTargetAtRoot(AbsolutePath.make(root), options, target.source);
      return options.readOnly ? withReadOnlyLandofile(reload) : reload;
    }),
    Effect.map((reloaded): DesiredAppTarget => reloaded),
  );

/**
 * The desired target an operation runs in place of an applied record. The Landofile at the
 * record's pinned root is planned again, and a file that now describes another app or a root
 * that now resolves to another directory is refused: a rename or retargeted path is a new
 * app location, not a superseded realization. A changed provider is not an identity mismatch;
 * placement owns that refusal and its `AppPlacementError` remediation.
 *
 * `capabilities` selects what the replan may consult: activation runs live, while tooling uses
 * the same offline mode ordinary tooling planning uses so a host-only task needs no provider.
 */
export const reloadAppliedTargetAsDesired = Effect.fnUntraced(function* (
  target: Extract<ResolvedAppTarget, { readonly phase: "applied" }>,
  options: PlanLoadedOptions,
) {
  // Planning can ask for approval, which must not be about the project in another directory.
  const root = yield* canonicalAppRoot(planAppIdentity(target.plan).appRoot);
  if (root !== target.plan.root)
    return yield* new AppResolveError({
      reason: "mismatch",
      detail: "canonical-root",
      message: `The recorded app root ${target.plan.root} now resolves to ${root}.`,
      remediation: "Restore the recorded path, or destroy the applied app and open the moved app explicitly.",
    });
  const reloaded = yield* reloadAppTarget(target, { readOnly: false, ...options });
  if (reloaded.plan.id !== target.plan.id)
    return yield* new AppResolveError({
      reason: "mismatch",
      detail: "app-identity",
      message: `The Landofile at ${target.root} describes app ${reloaded.plan.id} but ${target.plan.id} is applied.`,
      remediation:
        "Restore the Landofile that describes the applied app, or destroy it and open the renamed app explicitly.",
    });
  return reloaded;
});
