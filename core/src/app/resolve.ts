import { basename, dirname, join, resolve } from "node:path";
import { type AppHandleRuntimeServices, makeAppHandle } from "@lando/engine/app/handle";
import { makeAppLifecycle } from "@lando/engine/app/lifecycle";
import { type NormalizedAppSelector, normalizeAppSelector } from "@lando/engine/app/selector";
import {
  type ResolvedAppTarget,
  assertLandoVersionConstraint,
  assertUserAppIdNotReserved,
  loadUserLandofileAt,
  loadUserLandofileFile,
  userAppRef,
  withResolvedCwd,
} from "@lando/engine/landofile/app-resolution";
import { resolveAppliedStateTarget } from "@lando/engine/operations/applied-state-target";
import { runtimeServiceContext } from "@lando/engine/runtime/observability";
import { scopedLandofileRuntimeInputs } from "@lando/engine/services/landofile-live";
import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { provenanceOf } from "@lando/landofile/provenance";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import type { App, AppSelector } from "@lando/sdk/app";
import { mapFailures } from "@lando/sdk/command-result";
import { AppIdReservedError, AppResolveError } from "@lando/sdk/errors";
import { type AppPlan, LandofileShape, type LoadScopedLandofile } from "@lando/sdk/schema";
import {
  AppPlanner,
  LandofileService,
  type ProviderSelectionError,
  RuntimeCwd,
  type RuntimeProviderRegistry,
  type StateStore,
} from "@lando/sdk/services";
import { Context, Effect, Predicate, Schema, Scope } from "effect";
import { CliInvocation } from "../runtime/invocation-context";

type ResolvePlanServices = LandofileService | AppPlanner | RuntimeProviderRegistry | RuntimeCwd | StateStore;

interface ResolvedLandofilePlan {
  readonly plan: AppPlan;
  readonly landofile: LoadScopedLandofile;
}

const toAppResolveError = (cause: unknown): AppResolveError => {
  const tag = typeof cause === "object" && cause !== null ? (cause as { _tag?: string })._tag : undefined;
  if (tag === "AppResolveError") return cause as AppResolveError;
  if (cause instanceof AppIdReservedError) {
    return new AppResolveError({
      message: cause.message,
      reason: "not-found",
      detail: "reserved-id",
      cause,
      remediation: cause.remediation,
    });
  }
  return new AppResolveError({
    message: tag ? `Failed to resolve app (${tag}).` : "Failed to resolve app.",
    reason: "not-found",
    cause,
    remediation:
      "Run the command from an app directory with a Landofile, or pass an explicit root to the app.",
  });
};

type UserAppPlanError = Effect.Error<ReturnType<AppPlanner["Service"]["plan"]>>;

const isProviderSelectionError = (cause: UserAppPlanError): cause is ProviderSelectionError =>
  Predicate.isTagged(cause, "ProviderUnavailableError") ||
  Predicate.isTagged(cause, "NoProviderInstalledError") ||
  Predicate.isTagged(cause, "ProviderConfigError");

/** A loaded Landofile that fails to plan names its own failure, never a missing app. */
const planFailure = (cause: UserAppPlanError): AppResolveError =>
  new AppResolveError({
    message: cause.message,
    reason: isProviderSelectionError(cause) ? "provider-unavailable" : "plan-failed",
    remediation: cause.remediation,
    cause,
  });

const planResolvedLandofile = Effect.fnUntraced(function* (
  landofile: LoadScopedLandofile,
  root: string,
): Effect.fn.Return<ResolvedLandofilePlan, unknown, ResolvePlanServices> {
  const plan = yield* withResolvedCwd(
    root,
    // A handle plans with what its provider can answer now; activation replans against it live.
    AppPlanner.use((planner) => planner.plan(landofile, { purpose: "existing" })).pipe(
      mapFailures(planFailure),
    ),
  );
  return { plan, landofile };
}, mapFailures(toAppResolveError));

const planAt = Effect.fnUntraced(function* (
  dir: string | undefined,
): Effect.fn.Return<ResolvedLandofilePlan, unknown, ResolvePlanServices> {
  const runtimeCwd = yield* Effect.serviceOption(RuntimeCwd);
  const root = dir ?? (runtimeCwd._tag === "Some" ? runtimeCwd.value : (yield* CliInvocation).cwd);
  const landofileService = yield* LandofileService;
  const landofile = yield* loadUserLandofileAt(landofileService, root);
  return yield* planResolvedLandofile(landofile, root);
}, mapFailures(toAppResolveError));

const planFromShape = Effect.fnUntraced(function* (
  shape: LandofileShape,
  appRoot: string,
): Effect.fn.Return<ResolvedLandofilePlan, unknown, ResolvePlanServices> {
  const sourcePath = join(appRoot, ".lando.yml");
  const authored = yield* Schema.encodeEffect(LandofileShape)(shape, { onExcessProperty: "error" });
  const landofile = yield* loadAuthoredDocuments(
    [{ file: sourcePath, value: authored, provenance: provenanceOf(shape) }],
    { appRoot, file: sourcePath },
    yield* scopedLandofileRuntimeInputs,
  );
  yield* assertUserAppIdNotReserved(landofile);
  yield* assertLandoVersionConstraint(landofile.document, provenanceOf(landofile), { sourcePath });
  return yield* planResolvedLandofile(landofile, appRoot);
}, mapFailures(toAppResolveError));

const planFromLandofileFile = Effect.fnUntraced(function* (
  filePath: string,
): Effect.fn.Return<ResolvedLandofilePlan, unknown, ResolvePlanServices> {
  const landofile = yield* loadUserLandofileFile(filePath);
  return yield* planResolvedLandofile(landofile, dirname(filePath));
}, mapFailures(toAppResolveError));

const selectorMismatch = (detail: string): AppResolveError =>
  new AppResolveError({
    message: "App selector fields do not resolve to the same app.",
    reason: "mismatch",
    detail,
    remediation: "Use selector fields that resolve to the same app (matching id and root).",
  });

const sameResolvedApp = (left: AppPlan, right: AppPlan): boolean =>
  left.id === right.id && left.root === right.root;

const validatePlanMatch = (
  primary: ResolvedLandofilePlan,
  lower: Effect.Effect<ResolvedLandofilePlan, AppResolveError, ResolvePlanServices>,
  detail: string,
): Effect.Effect<ResolvedLandofilePlan, AppResolveError, ResolvePlanServices> =>
  lower.pipe(
    Effect.flatMap((resolved) =>
      sameResolvedApp(primary.plan, resolved.plan)
        ? Effect.succeed(primary)
        : Effect.fail(selectorMismatch(detail)),
    ),
  );

const validateLowerSelectors = (
  primary: Effect.Effect<ResolvedLandofilePlan, AppResolveError, ResolvePlanServices>,
  checks: ReadonlyArray<
    readonly [Effect.Effect<ResolvedLandofilePlan, AppResolveError, ResolvePlanServices>, string]
  >,
): Effect.Effect<ResolvedLandofilePlan, AppResolveError, ResolvePlanServices> =>
  primary.pipe(
    Effect.flatMap((resolved) =>
      checks.reduce(
        (effect, [check, detail]) =>
          effect.pipe(Effect.flatMap(() => validatePlanMatch(resolved, check, detail))),
        Effect.succeed(resolved) as Effect.Effect<
          ResolvedLandofilePlan,
          AppResolveError,
          ResolvePlanServices
        >,
      ),
    ),
  );

const resolvePlan = (
  selector: NormalizedAppSelector,
): Effect.Effect<ResolvedLandofilePlan, AppResolveError, ResolvePlanServices> => {
  switch (selector.kind) {
    case "cwd":
      return planAt(selector.cwd);
    case "root":
      return validateLowerSelectors(
        planAt(selector.root),
        selector.cwd === undefined ? [] : [[planAt(selector.cwd), "root+cwd"]],
      );
    case "landofile-path":
      return validateLowerSelectors(planFromLandofileFile(selector.path), [
        ...(selector.root === undefined ? [] : ([[planAt(selector.root), "landofile+root"]] as const)),
        ...(selector.cwd === undefined ? [] : ([[planAt(selector.cwd), "landofile+cwd"]] as const)),
      ]);
    case "landofile-shape":
      return validateLowerSelectors(
        planFromShape(selector.shape, selector.root),
        selector.cwd === undefined ? [] : [[planAt(selector.cwd), "landofile+cwd"]],
      );
    case "id":
      return selector.root === undefined && selector.cwd === undefined
        ? Effect.fail(
            new AppResolveError({
              message: `Cannot resolve app by id \`${selector.id}\` without a known root at this bootstrap level.`,
              reason: "unknown-id",
              detail: selector.id,
              remediation: `Pass root or cwd with id \`${selector.id}\`, or run from that app directory.`,
            }),
          )
        : validateLowerSelectors(
            planAt(selector.root ?? selector.cwd),
            selector.root !== undefined && selector.cwd !== undefined
              ? [[planAt(selector.cwd), "id+root+cwd"]]
              : [],
          ).pipe(
            Effect.flatMap((resolved) =>
              resolved.plan.id === selector.id
                ? Effect.succeed(resolved)
                : Effect.fail(
                    new AppResolveError({
                      message: `App id \`${selector.id}\` does not match the app \`${resolved.plan.id}\` at the selected root.`,
                      reason: "mismatch",
                      detail: "id+root",
                      remediation: `Use app id \`${resolved.plan.id}\` or open the app root that owns \`${selector.id}\`.`,
                    }),
                  ),
            ),
          );
  }
};

const targetFromResolved = (resolved: ResolvedLandofilePlan): ResolvedAppTarget => ({
  plan: resolved.plan,
  landofile: resolved.landofile,
  root: resolved.plan.root,
  app: userAppRef(resolved.plan),
});

const appliedFallbackRoot = (selector: NormalizedAppSelector): string | undefined => {
  switch (selector.kind) {
    case "cwd":
      return selector.cwd;
    case "root":
      return selector.root;
    case "id":
      return selector.root ?? selector.cwd;
    case "landofile-path":
    case "landofile-shape":
      return undefined;
  }
};

const selectorSource = (selector: NormalizedAppSelector): ResolvedAppTarget["source"] => {
  switch (selector.kind) {
    case "landofile-path":
      return { kind: "file", name: basename(selector.path) };
    case "landofile-shape":
      return { kind: "inline" };
    case "cwd":
    case "root":
    case "id":
      return undefined;
  }
};

const DESIRED_PLAN_UNAVAILABLE: ReadonlySet<AppResolveError["reason"]> = new Set([
  "not-found",
  "provider-unavailable",
  "plan-failed",
]);

const resolveTarget = (
  selector: NormalizedAppSelector,
): Effect.Effect<ResolvedAppTarget, AppResolveError, ResolvePlanServices> =>
  resolvePlan(selector).pipe(
    Effect.map((resolved): ResolvedAppTarget => {
      const source = selectorSource(selector);
      return { ...targetFromResolved(resolved), ...(source === undefined ? {} : { source }) };
    }),
    Effect.catch((desiredError) => {
      // An applied app stays reachable while its Landofile is missing or cannot plan.
      if (!DESIRED_PLAN_UNAVAILABLE.has(desiredError.reason)) return Effect.fail(desiredError);
      const root = appliedFallbackRoot(selector);
      if (root === undefined) return Effect.fail(desiredError);
      return withResolvedCwd(root, resolveAppliedStateTarget).pipe(
        mapFailures(toAppResolveError),
        Effect.flatMap((target) => {
          if (target === undefined) return Effect.fail(desiredError);
          if (selector.kind === "id" && target.plan.id !== selector.id) {
            return Effect.fail(selectorMismatch("id+applied-state"));
          }
          return Effect.succeed(target);
        }),
      );
    }),
  );

export type BoundAppHandle = (...args: [...Parameters<typeof makeAppHandle>, Scope.Closeable]) => App;

/**
 * Captures reusable services for the app handle. The runtime scope owns its
 * managed lifecycle, and scoped methods receive their scope from the caller.
 */
export const buildAppHandle = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
  makeHandle?: BoundAppHandle,
): Effect.fn.Return<App, never, AppHandleRuntimeServices | Scope.Scope> {
  const runtime = runtimeServiceContext(
    Context.omit(Scope.Scope)(yield* Effect.context<AppHandleRuntimeServices>()),
  );
  const runtimeScope = yield* Effect.scope;
  const handleScope = yield* Scope.fork(runtimeScope, "sequential");
  const lifecycle = yield* makeAppLifecycle(handleScope);
  const { appOperations } = yield* Effect.promise(() => import("@lando/engine/app/operations"));
  return makeHandle === undefined
    ? makeAppHandle(target, runtime, appOperations, lifecycle)
    : makeHandle(target, runtime, appOperations, lifecycle, handleScope);
});

export const resolveBoundApp = Effect.fn("LandoRuntime.resolveApp")(function* (
  selector?: AppSelector,
  makeHandle?: BoundAppHandle,
): Effect.fn.Return<App, AppResolveError, AppHandleRuntimeServices | RuntimeCwd | Scope.Scope> {
  const normalized = yield* Effect.fromResult(normalizeAppSelector(selector));
  const cwd = yield* RuntimeCwd;
  const target = yield* withAppDiscovery(
    cwd,
    resolveTarget(
      normalized.kind === "landofile-path"
        ? { ...normalized, path: resolve(cwd, normalized.path) }
        : normalized,
    ),
  );
  return yield* buildAppHandle(target, makeHandle);
});

/**
 * Resolves an app from an optional `AppSelector` and returns a stable, branded
 * `App` handle bound to the current runtime. The resolved plan, root, and
 * Landofile are captured once; handle methods reuse them instead of
 * re-discovering from the host's working directory. Selector precedence is
 * `id > landofile > root > cwd`.
 * Storage list and prune revalidate the selected source before acting. Other
 * file edits, including app agentEnv.enabled:false, require re-resolution with the
 * original selector (and an updated shape for object selectors). Exec, deep
 * info, and tooling reuse the captured object even when agentEnv is omitted.
 * Global ConfigService policy and the process emergency veto remain live at
 * invocation time under their existing semantics; provider status stays live.
 */
export const resolveApp = (selector?: AppSelector) => resolveBoundApp(selector);
