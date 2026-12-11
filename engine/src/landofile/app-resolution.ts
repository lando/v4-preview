import { join } from "node:path";
import {
  type DesiredAppTarget,
  type ResolvedAppTarget,
  type UserAppResolution,
  type UserLandofileError,
  makeUserAppResolution,
  userAppRef,
} from "@lando/landofile/app-resolution";
import { LANDOFILE_NAME } from "@lando/landofile/discovery";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import { type LandofileProvenance, provenanceOf, versionConstraintsFor } from "@lando/landofile/provenance";
import {
  type VersionConstraintEntry,
  evaluateVersionConstraints,
  isVersionConstraintSkipped,
} from "@lando/landofile/version-constraint";
import { AppResolveError, LandofileParseError, LandofileVersionConstraintError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type LandoCommandWarning,
  type LandofileShape,
  type LoadScopedLandofile,
  planAppIdentity,
} from "@lando/sdk/schema";
import { AppPlanner, LandofileService, type PlanCapabilitySource } from "@lando/sdk/services";
import { Effect } from "effect";
import { canonicalAppRoot } from "../operations/app-root-identity.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { HostExecutionDefaults } from "../services/host-execution-context.ts";
import { scopedLandofileRuntimeInputs, withReadOnlyLandofile } from "../services/landofile-live.ts";
import { CORE_VERSION } from "../version.ts";

export type {
  AppliedAppTarget,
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

export interface LandoVersionConstraintOptions {
  readonly runningVersion?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly sourcePath?: string;
}

const RANGE_SYNTAX_REMEDIATION = 'Use a valid semver range such as ">=4.1 <5", "^4.0.0", or "~4.1".';
const VERSION_CONSTRAINT_REMEDIATION =
  "Run `lando update` to move to a satisfying Lando version, or edit the `lando:` constraint in your Landofile.";

const warnConstraintSkipped = (unsatisfied: ReadonlyArray<VersionConstraintEntry>, runningVersion: string) =>
  publishCommandWarnings(
    unsatisfied.map(
      (entry): LandoCommandWarning => ({
        code: "LANDO_VERSION_CONSTRAINT_SKIPPED",
        message: `Skipping unsatisfied Lando version constraint "${entry.range}" from ${entry.source} (running ${runningVersion}); LANDO_SKIP_VERSION_CONSTRAINT is set.`,
        remediation: VERSION_CONSTRAINT_REMEDIATION,
        context: {
          range: entry.range,
          source: entry.source,
          layer: entry.layer,
          order: String(entry.order),
          runningVersion,
        },
      }),
    ),
  );

export const assertLandoVersionConstraint = (
  landofile: LandofileShape,
  provenance: LandofileProvenance | undefined,
  options?: LandoVersionConstraintOptions,
): Effect.Effect<void, LandofileParseError | LandofileVersionConstraintError> => {
  const constraints = versionConstraintsFor(provenance, landofile, options?.sourcePath ?? LANDOFILE_NAME);
  if (constraints.length === 0) return Effect.void;

  const runningVersion = options?.runningVersion ?? CORE_VERSION;
  const env = options?.env ?? process.env;
  const { invalid, unsatisfied } = evaluateVersionConstraints(constraints, runningVersion);
  const bad = invalid[0];
  if (bad !== undefined) {
    return Effect.fail(
      new LandofileParseError({
        message: `Landofile "lando:" is not a valid semver range: "${bad.range}". ${RANGE_SYNTAX_REMEDIATION}`,
        filePath: bad.source,
        line: undefined,
        column: undefined,
        remediation: `Edit the lando: field in ${bad.source}: ${RANGE_SYNTAX_REMEDIATION}`,
      }),
    );
  }
  if (unsatisfied.length === 0) return Effect.void;
  if (isVersionConstraintSkipped(env)) return warnConstraintSkipped(unsatisfied, runningVersion);

  return Effect.fail(
    new LandofileVersionConstraintError({
      message: `The running Lando version ${runningVersion} does not satisfy the Landofile \`lando:\` constraint ${unsatisfied
        .map(
          (entry: VersionConstraintEntry) =>
            `"${entry.range}" (${entry.source}; ${entry.layer} layer, order ${entry.order})`,
        )
        .join(", ")}.`,
      constraints: unsatisfied,
      runningVersion,
      remediation: VERSION_CONSTRAINT_REMEDIATION,
    }),
  );
};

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

interface PlanLoadedOptions {
  readonly capabilities: PlanCapabilitySource;
  readonly readOnly?: boolean;
}

export const planLoadedApp = Effect.fnUntraced(function* (
  landofile: LoadScopedLandofile,
  options: PlanLoadedOptions,
) {
  const planner = yield* AppPlanner;
  return yield* planner.plan(landofile, {
    capabilities: options.capabilities,
    ...(options.readOnly === true ? { readOnly: true } : {}),
  });
});

/** A user target for a plan; activation trusts a `live` plan and replans any other. */
export const plannedAppTarget = (
  plan: AppPlan,
  landofile: LoadScopedLandofile,
  capabilities: PlanCapabilitySource,
): DesiredAppTarget => ({
  plan,
  root: plan.root,
  app: userAppRef(plan),
  landofile,
  ...(capabilities === "live" ? { capabilities } : {}),
});

const planDesired = Effect.fnUntraced(function* (options: PlanLoadedOptions) {
  const landofile = yield* loadUserLandofile(yield* LandofileService);
  const plan = yield* planLoadedApp(landofile, options);
  return { plan, landofile };
});

/** The current folder's app planned against whatever its provider can answer now. */
export const planDesiredApp = planDesired({ capabilities: "available" });

export const resolveDesiredAppTarget = (capabilities: PlanCapabilitySource) =>
  Effect.map(planDesired({ capabilities }), ({ plan, landofile }) =>
    plannedAppTarget(plan, landofile, capabilities),
  );
export const resolveDesiredAppTargetReadOnly = withReadOnlyLandofile(
  Effect.map(planDesired({ capabilities: "available", readOnly: true }), ({ plan, landofile }) =>
    plannedAppTarget(plan, landofile, "available"),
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
    ...plannedAppTarget(plan, landofile, options.capabilities),
    ...(source === undefined ? {} : { source }),
  } satisfies DesiredAppTarget;
});

export const resolveDesiredAppTargetAtRoot = (root: AbsolutePath, capabilities: PlanCapabilitySource) =>
  desiredTargetAtRoot(root, { capabilities, readOnly: false });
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
export const reloadAppliedTargetAsDesired = (
  target: Extract<ResolvedAppTarget, { readonly phase: "applied" }>,
  capabilities: PlanCapabilitySource,
) =>
  reloadAppTarget(target, { readOnly: false, capabilities }).pipe(
    Effect.flatMap((reloaded) => {
      if (reloaded.plan.id !== target.plan.id) {
        return Effect.fail(
          new AppResolveError({
            reason: "mismatch",
            detail: "app-identity",
            message: `The Landofile at ${target.root} describes app ${reloaded.plan.id} but ${target.plan.id} is applied.`,
            remediation:
              "Restore the Landofile that describes the applied app, or destroy it and open the renamed app explicitly.",
          }),
        );
      }
      if (reloaded.plan.root !== target.plan.root) {
        return Effect.fail(
          new AppResolveError({
            reason: "mismatch",
            detail: "canonical-root",
            message: `The recorded app root ${target.plan.root} now resolves to ${reloaded.plan.root}.`,
            remediation:
              "Restore the recorded path, or destroy the applied app and open the moved app explicitly.",
          }),
        );
      }
      return Effect.succeed(reloaded);
    }),
  );
