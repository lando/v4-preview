import { withAppStorageActivation } from "@lando/container-runtime/provider-assembly";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { type AppPlacementError, GlobalAppError } from "@lando/sdk/errors";
import type { AppPlan } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { prepareProvider } from "../providers/prepared.ts";
import { activeGlobalPolicyChange } from "./activation-scope.ts";
import { installAndLoadGlobalPlan } from "./catalog.ts";
import { readGlobalPolicy } from "./enablement.ts";
import { resolveGlobalPlacement } from "./placement.ts";

/** Verify saved intent directly: a nested command can save policy before generation fails. */
const captureGlobalStartupAdmission = Effect.fn("GlobalApp.captureStartupAdmission")(function* () {
  const store = yield* StateStore;
  const expected = sha256Hex(canonicalJson(yield* readGlobalPolicy()));
  return Effect.gen(function* () {
    const current = sha256Hex(canonicalJson(yield* readGlobalPolicy()));
    if (current !== expected)
      return yield* Effect.fail(
        new GlobalAppError({
          operation: "startup-admission",
          message: "Global service policy changed after this command planned its services.",
          remediation:
            "Repeat the command to load the current policy. Run `lando global:list` to inspect enabled services.",
        }),
      );
  }).pipe(Effect.provideService(StateStore, store));
});

// Cold ensure and explicit activation share the policy snapshot that belongs to the
// installed plan. In particular, restart must not take a new snapshot after stop hooks.
export const loadGlobalActivation = Effect.fn("GlobalApp.loadActivation")(function* <E, R>(
  services: readonly string[] | undefined,
  admitIdle: (plan: AppPlan) => Effect.Effect<boolean, E, R>,
) {
  if ((yield* activeGlobalPolicyChange) !== undefined)
    return yield* new GlobalAppError({
      operation: "consumer-admission",
      message: "A global policy change is still reconciling.",
      remediation: "Retry application startup after the policy operation finishes.",
    });
  const loaded = yield* installAndLoadGlobalPlan(services === undefined ? {} : { services }, admitIdle);
  const verifyAdmission = yield* captureGlobalStartupAdmission();
  const selectProvider = Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.select(loaded.plan));
  return { loaded, verifyAdmission, selectProvider };
});

export type VerifyGlobalStorage = Effect.Effect<void, AppPlacementError>;

export const withGlobalActivationStorage = Effect.fnUntraced(function* <A, E, R>(
  plan: AppPlan,
  options: { readonly provider: RuntimeProviderShape; readonly intent: "activate" | "observe" },
  body: (verifyStorage: VerifyGlobalStorage) => Effect.Effect<A, E, R>,
) {
  const { provider, intent } = options;
  const registry = yield* RuntimeProviderRegistry;
  const recorded = yield* registry.readAppliedPlanStrict(plan);
  const { plan: placed } = yield* resolveGlobalPlacement();
  const records = [recorded, placed];
  const verifyStorage = requireOwningEngine(provider, "global", records);
  const holding = recorded ?? placed;
  yield* verifyStorage;
  if (intent === "observe" || provider.readEngineIdentity === undefined) return yield* body(verifyStorage);
  if (holding === undefined) yield* prepareProvider(provider);
  // Pass a bound plan as evidence so this path cannot initialize for an existing realization.
  return yield* withAppStorageActivation(provider, holding ?? plan, body(verifyStorage));
});
