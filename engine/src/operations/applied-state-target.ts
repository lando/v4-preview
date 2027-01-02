import { basename } from "node:path";
import { findAppRoot } from "@lando/landofile/discovery";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { AppResolveError, type NoProviderInstalledError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  type AppRef,
  type AppliedAppPlan,
  type ResourceOwnership,
  appIdentityKey,
  normalizeAppSlug,
} from "@lando/sdk/schema";
import {
  type AppliedOrphanGroup,
  LandofileService,
  type ProviderError,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect } from "effect";
import { type ResolvedAppTarget, loadUserLandofileAt, userAppRef } from "../landofile/app-resolution.ts";
import { resolveAppIdentity } from "../planner/app-identity.ts";
import { TeardownProvider } from "../providers/app-placement.ts";
import { matchesAppPlanIdentity } from "../providers/app-plan-identity.ts";

const mismatch = (detail: string): AppResolveError =>
  new AppResolveError({
    message: "The applied app state does not match the selected app ownership.",
    reason: "mismatch",
    detail,
    remediation: "Restore the matching app root or remove the conflicting provider state before retrying.",
  });

export const validateResolvedAppTarget = Effect.fnUntraced(function* (target: ResolvedAppTarget) {
  const registry = yield* RuntimeProviderRegistry;
  const plan = target.plan;
  const identity = plan.identity;
  if (target.root !== plan.root) {
    return yield* Effect.fail(mismatch("canonical-root"));
  }
  if (target.app.id !== plan.id || target.app.root !== plan.root) {
    return yield* Effect.fail(mismatch("app-ref"));
  }
  if (identity !== undefined) {
    if (plan.root !== identity.appRoot) {
      return yield* Effect.fail(mismatch("canonical-root"));
    }
    const canonicalIdentity = yield* resolveAppIdentity(target.root);
    if (canonicalIdentity.appRoot !== identity.appRoot) {
      return yield* Effect.fail(mismatch("canonical-root"));
    }
    if (canonicalIdentity.ownerKey !== identity.ownerKey) {
      return yield* Effect.fail(mismatch("owner-key"));
    }
  }
  const provider = yield* registry.select(plan);
  if (provider.id !== String(plan.provider)) {
    return yield* Effect.fail(mismatch("provider"));
  }
  return target;
});

/** The target of a provider's applied record: topology for teardown, never invocation-time steps. */
export const appliedStateTarget = (plan: AppliedAppPlan) =>
  plan.identity === undefined
    ? Effect.fail(mismatch("identity"))
    : validateResolvedAppTarget({
        phase: "applied",
        plan,
        root: plan.root,
        app: userAppRef(plan),
      } satisfies ResolvedAppTarget);

export const missingRootAppliedTarget = Effect.fnUntraced(function* (
  plan: AppliedAppPlan,
  root: AbsolutePath,
) {
  if (plan.identity === undefined) return yield* Effect.fail(mismatch("identity"));
  if (plan.identity.appRoot !== root || plan.root !== root) {
    return yield* Effect.fail(mismatch("canonical-root"));
  }
  if (plan.identity.ownerKey !== appIdentityKey("owner", root)) {
    return yield* Effect.fail(mismatch("owner-key"));
  }
  const registry = yield* RuntimeProviderRegistry;
  const provider = yield* registry.select(plan);
  if (provider.id !== String(plan.provider)) return yield* Effect.fail(mismatch("provider"));
  return { phase: "applied", plan, root: plan.root, app: userAppRef(plan) } satisfies ResolvedAppTarget;
});

/**
 * Which record answers for the cwd. `ancestor` also accepts an enclosing app's. The others take only
 * the discovered app's own, and `root-or-leftovers` reads containers without a record as none.
 */
type RecordLookup = "ancestor" | "root" | "root-or-leftovers";

const appliedStateTargetForCwd = Effect.fnUntraced(function* (lookup: RecordLookup) {
  const registry = yield* RuntimeProviderRegistry;
  const discovered = yield* findAppRoot();
  const cwdIdentity = yield* resolveAppIdentity(discovered ?? (yield* discoveryCwd()));
  const exact = lookup !== "ancestor" && discovered !== undefined;
  const plan = yield* registry
    .resolveAppliedPlan(cwdIdentity.appRoot, undefined, exact ? "exact" : "ancestor")
    .pipe(
      Effect.catchTag("AppResolveError", (error) =>
        exact &&
        lookup === "root-or-leftovers" &&
        error.reason === "mismatch" &&
        error.detail === "provider-resources"
          ? Effect.succeed(undefined)
          : Effect.fail(error),
      ),
    );
  const target = plan === undefined ? undefined : yield* appliedStateTarget(plan);
  return { target, root: cwdIdentity.appRoot, exact };
});

export const resolveAppliedStateTarget = appliedStateTargetForCwd("ancestor").pipe(
  Effect.map(({ target }) => target),
);
export const resolveAppliedOpenTarget = appliedStateTargetForCwd("root").pipe(
  Effect.map(({ target }) => target),
);
export const resolveAppliedLogsTarget = appliedStateTargetForCwd("root-or-leftovers");

/** What teardown may act on for the discovered app root, decided before any desired config loads. */
export type TeardownResolution =
  | {
      readonly kind: "applied";
      readonly target: ResolvedAppTarget;
      readonly reconcileApp?: AppRef;
      readonly ownership?: ReadonlyArray<ResourceOwnership>;
    }
  | {
      readonly kind: "owned";
      readonly root: AbsolutePath;
      readonly ownership: ReadonlyArray<ResourceOwnership>;
      readonly landofilePresent: boolean;
    }
  | {
      readonly kind: "orphans";
      readonly root: AbsolutePath;
      readonly groups: ReadonlyArray<AppliedOrphanGroup>;
      readonly ownership?: ReadonlyArray<ResourceOwnership>;
      readonly landofilePresent: boolean;
    }
  | { readonly kind: "absent"; readonly root: AbsolutePath; readonly landofilePresent: boolean };

export const teardownResolutionAt = Effect.fnUntraced(function* <E, R>(
  root: AbsolutePath,
  landofilePresent: boolean,
  targetFor: (plan: AppliedAppPlan) => Effect.Effect<ResolvedAppTarget, E, R>,
  app?: Pick<AppRef, "kind" | "id">,
): Effect.fn.Return<
  TeardownResolution,
  E | AppResolveError | ProviderError | NoProviderInstalledError,
  R | RuntimeProviderRegistry
> {
  const registry = yield* RuntimeProviderRegistry;
  const evidence = yield* registry.resolveTeardownEvidence(root, app);
  switch (evidence.kind) {
    case "applied":
      yield* registry.readAppliedPlanStrict(evidence.plan);
      return {
        kind: "applied",
        target: yield* targetFor(evidence.plan),
        ...(evidence.ownership === undefined ? {} : { ownership: evidence.ownership }),
      };
    case "orphans":
      for (const group of evidence.groups) {
        yield* registry.readAppliedPlanStrict({ id: group.appId, provider: group.providerId });
      }
      return {
        kind: "orphans",
        root,
        groups: evidence.groups,
        landofilePresent,
        ...(evidence.ownership === undefined ? {} : { ownership: evidence.ownership }),
      };
    case "owned":
      for (const hints of evidence.ownership) {
        for (const id of hints.appIds) {
          yield* registry.readAppliedPlanStrict({ id, provider: hints.providerId });
        }
      }
      return { kind: "owned", root, ownership: evidence.ownership, landofilePresent };
    case "absent":
      return { kind: "absent", root, landofilePresent };
  }
});

/**
 * Resolves what teardown may act on for one canonical root. The caller has already
 * established `landofilePresent` at exactly that root; no ancestor walk happens here.
 */
export const teardownResolutionAtRoot = <E, R>(
  root: AbsolutePath,
  landofilePresent: boolean,
  targetFor: (plan: AppliedAppPlan) => Effect.Effect<ResolvedAppTarget, E, R>,
) =>
  teardownResolutionAt(root, landofilePresent, targetFor).pipe(
    Effect.catchIf(
      (error): error is AppResolveError => error instanceof AppResolveError,
      (error) => {
        if (error.reason !== "ambiguous" || !landofilePresent) return Effect.fail(error);
        return Effect.gen(function* () {
          const loaded = yield* loadUserLandofileAt(yield* LandofileService, root).pipe(
            Effect.catch(() => Effect.fail(error)),
          );
          const app: AppRef = {
            kind: "user",
            id: normalizeAppSlug(loaded.document.name, root),
            root,
          };
          const registry = yield* RuntimeProviderRegistry;
          const providerId = yield* TeardownProvider;
          const plans = (yield* registry.appliedPlansFor(
            root,
            providerId === undefined ? undefined : { providerId },
          )).filter(
            (plan) =>
              (providerId === undefined || plan.provider === providerId) && matchesAppPlanIdentity(plan, app),
          );
          const selected = plans.find((plan) => plan.id === app.id) ?? plans[0];
          if (selected === undefined) return yield* Effect.fail(error);
          const resolution = yield* teardownResolutionAt(root, true, targetFor, userAppRef(selected));
          return resolution.kind === "applied" ? { ...resolution, reconcileApp: app } : resolution;
        });
      },
    ),
  );

export const resolveTeardownResolution = Effect.gen(function* () {
  const discovered = yield* findAppRoot();
  const identity = yield* resolveAppIdentity(discovered ?? (yield* discoveryCwd()));
  return yield* teardownResolutionAtRoot(identity.appRoot, discovered !== undefined, appliedStateTarget);
});

export const withTeardownResolution = <A, E, R>(handlers: {
  readonly owned: (
    resolution: Extract<TeardownResolution, { readonly kind: "owned" }>,
  ) => Effect.Effect<A, E, R>;
  readonly applied: (target: ResolvedAppTarget, reconcileApp?: AppRef) => Effect.Effect<A, E, R>;
  readonly orphans: (
    resolution: Extract<TeardownResolution, { readonly kind: "orphans" }>,
  ) => Effect.Effect<A, E, R>;
  readonly absent: (
    resolution: Extract<TeardownResolution, { readonly kind: "absent" }>,
  ) => Effect.Effect<A, E, R>;
}) =>
  resolveTeardownResolution.pipe(
    Effect.flatMap((resolution) => {
      switch (resolution.kind) {
        case "applied":
          return handlers.applied(resolution.target, resolution.reconcileApp);
        case "orphans":
          return handlers.orphans(resolution);
        case "owned":
          return handlers.owned(resolution);
        case "absent":
          return handlers.absent(resolution);
        default: {
          const unreachable: never = resolution;
          return unreachable;
        }
      }
    }),
  );

export const teardownDesiredOrUnchanged = <A, E, R, D, DR>(
  resolution: Extract<TeardownResolution, { readonly kind: "absent" }>,
  onDesired: (desired: ResolvedAppTarget) => Effect.Effect<A, E, R>,
  unchanged: (app: string) => A,
  desired: Effect.Effect<ResolvedAppTarget, D, DR>,
) =>
  desired.pipe(
    Effect.map((desired): ResolvedAppTarget | undefined => desired),
    Effect.catch((error) => (resolution.landofilePresent ? Effect.succeed(undefined) : Effect.fail(error))),
    Effect.flatMap((desired) =>
      desired === undefined ? Effect.succeed(unchanged(basename(resolution.root))) : onDesired(desired),
    ),
  );
