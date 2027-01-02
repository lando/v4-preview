import {
  type EnginePlacementRecord,
  destroyCommand,
  isPodmanStorageIdentity,
  observeEnginePlacement,
} from "@lando/sdk/engine-placement";
import { AppPlacementError, AppResolveError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlanBase, type AppRef, type ProviderId } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import { canonicalMissingAppRoot } from "../operations/app-mutation-lock.ts";
import { SCRATCH_EXTENSION_KEY } from "../scratch-app/identity.ts";
import { matchesAppPlanIdentity } from "./app-plan-identity.ts";

export const TeardownProvider = Context.Reference<ProviderId | undefined>("@lando/engine/TeardownProvider", {
  defaultValue: () => undefined,
});

export const ambiguousAppPlacement = (app: AppRef, root: AbsolutePath, providers: readonly ProviderId[]) =>
  new AppResolveError({
    message: `App ${app.id} has multiple applied plans on providers: ${providers.join(", ")}.`,
    reason: "ambiguous",
    detail: "provider-resources",
    remediation: `From ${root}, remove each unwanted realization explicitly: ${providers.map((provider) => `\`${destroyCommand(app, provider)}\``).join("; ")}. Then retry.`,
  });

/** Applied plans claim placement; inventories alone do not. This never contacts a runtime. */
export const resolveAppPlacement = Effect.fn("AppPlacement.resolve")(function* (
  app: AppRef,
  desired: ProviderId,
  providerId?: ProviderId,
  observe = false,
) {
  const root = AbsolutePath.make(yield* canonicalMissingAppRoot(app.root));
  const registry = yield* RuntimeProviderRegistry;
  // The global root realizes only the global app, so its placement reads no other app's record.
  const discovered = yield* registry.appliedPlansFor(root, {
    ...(providerId === undefined ? {} : { providerId }),
    ...(observe ? { observe: true } : {}),
    ...(app.kind === "global" ? { appId: AppId.make(app.id) } : {}),
  });
  const plans = discovered.filter(
    (plan) =>
      (plan.identity?.appRoot ?? plan.root) === root &&
      (providerId === undefined || plan.provider === providerId) &&
      matchesAppPlanIdentity(plan, app),
  );
  const current = app.kind === "user" ? plans.filter((plan) => plan.id === app.id) : plans;
  const superseded = app.kind === "user" ? plans.filter((plan) => plan.id !== app.id) : [];
  const providers = [...new Set(plans.map((plan) => plan.provider))];
  if (current.length > 1 || (app.kind !== "user" && providers.length > 1))
    return yield* ambiguousAppPlacement(app, root, providers);
  return {
    desired,
    realized: plans.find((plan) => plan.provider !== desired)?.provider ?? providers[0],
    plan: current[0],
    superseded,
  };
});

export const ensureAppPlacementState = Effect.fn("AppPlacement.ensureState")(function* (
  app: AppRef,
  desired: ProviderId,
) {
  const registry = yield* RuntimeProviderRegistry;
  if (app.kind !== "global")
    yield* registry.readAppliedPlanStrict({ id: AppId.make(app.id), provider: desired });
  const placement = yield* resolveAppPlacement(app, desired);
  const realized = placement.realized;
  if (realized !== undefined && realized !== desired)
    return yield* Effect.fail(
      new AppPlacementError({
        app,
        desiredProviderId: desired,
        realizedProviderId: realized,
        message: `App ${app.id} runs on ${realized}, but creation selects ${desired}.`,
        remediation: `From ${app.root}, run \`${destroyCommand(app, realized)}\` before starting on ${desired}. To keep the existing realization, select ${realized} instead.`,
      }),
    );
  return placement;
});

export const ensureAppPlacement = Effect.fn("AppPlacement.ensure")(function* (
  app: AppRef,
  desired: ProviderId,
) {
  return (yield* ensureAppPlacementState(app, desired)).desired;
});

export class EngineMismatchError extends AppPlacementError {}

export const requireOwningEngine = Effect.fn("AppPlacement.requireOwningEngine")(function* (
  provider: Pick<
    RuntimeProviderShape,
    "id" | "engineIdentity" | "readEngineIdentity" | "ensureReady" | "getStatus"
  >,
  kind: AppRef["kind"],
  plans: readonly (EnginePlacementRecord | undefined)[],
  readiness?: "before-preparation",
): Effect.fn.Return<void, AppPlacementError> {
  if (!plans.some((plan) => plan?.provider === provider.id)) return;
  if (
    readiness === "before-preparation" &&
    provider.readEngineIdentity !== undefined &&
    provider.ensureReady !== undefined &&
    plans.every((plan) => plan?.provider !== provider.id || isPodmanStorageIdentity(plan.engineIdentity))
  ) {
    const status = yield* provider.getStatus.pipe(Effect.result);
    if (status._tag === "Success" && status.success.state === "idle") return;
  }
  const mismatch = yield* observeEnginePlacement({ provider, kind, records: plans });
  if (mismatch !== undefined)
    return yield* new EngineMismatchError({
      app: mismatch.app,
      desiredProviderId: mismatch.desiredProviderId,
      realizedProviderId: mismatch.realizedProviderId,
      message: mismatch.message,
      remediation: mismatch.remediation,
    });
});

export const admitRecordedApp = (
  provider: RuntimeProviderShape,
  kind: AppRef["kind"],
  records: readonly (EnginePlacementRecord | undefined)[],
): Effect.Effect<RuntimeProviderShape, AppPlacementError> =>
  requireOwningEngine(provider, kind, records).pipe(Effect.as(provider));

/** The app kind a plan realizes, for wording a refusal's retirement command. */
export const planAppKind = (plan: Pick<AppPlanBase, "extensions">): "scratch" | "user" =>
  Object.hasOwn(plan.extensions, SCRATCH_EXTENSION_KEY) ? "scratch" : "user";

export const observedAppPlan = Effect.fn("AppPlacement.observedPlan")(function* (
  plan: AppPlanBase,
  observe = false,
) {
  const placement = yield* resolveAppPlacement(
    { kind: "user", id: plan.id, root: plan.root },
    plan.provider,
    undefined,
    observe,
  );
  return placement.plan ?? plan;
});
