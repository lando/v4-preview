import { dirname } from "node:path";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { AppLockTimeoutError, AppPlacementError, GlobalAppError, StateStoreError } from "@lando/sdk/errors";
import {
  GlobalAppService,
  type PathsService,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Schema, type Scope } from "effect";

import {
  canonicalMissingAppRoot,
  heldGlobalAppMutationRoot,
  withAppMutationLock,
} from "../operations/app-mutation-lock.ts";
import {
  ensureAppPlacementState,
  requireOwningEngine,
  resolveAppPlacement,
} from "../providers/app-placement.ts";
import { hostProviderSelection } from "../providers/host-provider.ts";

export type GlobalMutationServices = GlobalAppService | PathsService | StateStore | PrivateFileAccessService;

const ContributionPolicy = Schema.Struct({
  defaultEnabled: Schema.Boolean,
  enabled: Schema.optionalKey(Schema.Boolean),
});
const PluginPolicy = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  contributions: Schema.Record(Schema.String, ContributionPolicy),
});
export const GlobalPolicy = Schema.Struct({
  revision: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  ),
  plugins: Schema.Record(Schema.String, PluginPolicy),
});
export type GlobalPolicy = typeof GlobalPolicy.Type;
export const GLOBAL_POLICY_VERSION = 1;
export const emptyGlobalPolicy = (): GlobalPolicy => ({ revision: 0, plugins: {} });

export const policyError = (cause: StateStoreError) =>
  new GlobalAppError({
    operation: "policy",
    message: "Unable to read or update global service policy.",
    remediation: storeErrorRemediation(
      cause,
      `Repair the policy document or permissions at ${cause.path ?? "global.config.yml"}, then retry.`,
    ),
    cause,
  });

export const globalPolicyBucket = Effect.fn("GlobalApp.policyBucket")(function* () {
  return yield* (yield* StateStore)
    .open({
      root: "userConf",
      key: "global.config.yml",
      schema: GlobalPolicy,
      version: GLOBAL_POLICY_VERSION,
      codec: {
        encode: (policy) => Bun.YAML.stringify(policy),
        decode: (raw) =>
          Schema.decodeUnknownSync(GlobalPolicy, { onExcessProperty: "error" })(
            Bun.YAML.parse(new TextDecoder().decode(raw)),
          ),
      },
      lock: "advisory",
      onCorrupt: "fail",
      default: emptyGlobalPolicy(),
    })
    .pipe(mapFailures(policyError));
});

const HeldGlobalPolicy = Context.Reference<{ readonly policy: string; readonly root: string } | undefined>(
  "@lando/engine/HeldGlobalPolicy",
  { defaultValue: () => undefined },
);

/** Policy identity is shared even when embedded hosts use different runtime and data roots. */
export const globalPolicyIdentity = Effect.gen(function* () {
  const bucket = yield* globalPolicyBucket();
  return yield* canonicalMissingAppRoot(bucket.path);
});

const globalPlacementInput = Effect.gen(function* () {
  const selection = yield* hostProviderSelection;
  const globalApp = yield* GlobalAppService;
  const app = { kind: "global" as const, id: "global", root: (yield* globalApp.paths).root };
  return { selection, app };
});

export const resolveGlobalPlacement = Effect.fn("GlobalApp.resolvePlacement")(function* () {
  const { selection, app } = yield* globalPlacementInput;
  return { ...(yield* resolveAppPlacement(app, selection.providerId, undefined, true)), selection };
});

const globalCreatePlacement = Effect.fn("GlobalApp.createPlacement")(
  function* () {
    const { selection, app } = yield* globalPlacementInput;
    return yield* ensureAppPlacementState(app, selection.providerId).pipe(
      mapFailures((error) =>
        error instanceof AppPlacementError && selection.source === "env"
          ? new AppPlacementError({
              app: error.app,
              message: error.message,
              desiredProviderId: error.desiredProviderId,
              realizedProviderId: error.realizedProviderId,
              remediation: `${error.remediation} Unset \`LANDO_PROVIDER\` before keeping the old provider.`,
            })
          : error,
      ),
    );
  },
  mapFailures((cause) =>
    cause instanceof AppPlacementError
      ? cause
      : new GlobalAppError({
          message: "Unable to resolve global app placement.",
          operation: "placement",
          remediation:
            causeRemediation(cause) ?? "Run `lando setup` to install a runtime provider, then retry.",
          cause,
        }),
  ),
);

export const globalCreateProviderId = () =>
  globalCreatePlacement().pipe(Effect.map(({ desired }) => desired));

export const selectGlobalCreateProvider = Effect.fn("GlobalApp.selectCreateProvider")(function* () {
  const { desired: providerId, plan } = yield* globalCreatePlacement();
  const registry = yield* RuntimeProviderRegistry;
  const provider = yield* registry.select(providerId);
  yield* requireOwningEngine(provider, "global", [plan]);
  return { providerId, provider };
});

export const globalObserveProviderId = resolveGlobalPlacement().pipe(
  Effect.map(({ desired, realized }) => realized ?? desired),
);

/** Acquire shared policy before the actual global app, preserving its pinned runtime root. */
export const withGlobalMutation = Effect.fnUntraced(function* <A, E, R>(
  body: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | GlobalAppError, Exclude<R, Scope.Scope> | GlobalMutationServices> {
  const globalApp = yield* GlobalAppService;
  const paths = yield* globalApp.paths;
  const coordinate = Effect.gen(function* () {
    const policy = yield* globalPolicyIdentity;
    const root = yield* canonicalMissingAppRoot(paths.root);
    const held = yield* HeldGlobalPolicy;
    const actualRootHeld = yield* heldGlobalAppMutationRoot;
    if (held === undefined && actualRootHeld !== undefined) {
      return yield* Effect.fail(
        new StateStoreError({
          reason: "lock",
          operation: "globalPolicyLockUpgrade",
          path: policy,
          remediation:
            "Acquire the global policy coordinator before the global app mutation lock. Run this operation after the current global mutation finishes.",
        }),
      );
    }
    if (held !== undefined && (held.policy !== policy || held.root !== root)) {
      return yield* Effect.fail(
        new StateStoreError({
          reason: "lock",
          operation: "nestedGlobalPolicyMutation",
          path: policy,
          remediation:
            "Finish the current global operation before mutating another global policy or app root.",
        }),
      );
    }
    // Capturing the full body exit preserves typed failure roles and defects outside lock error mapping.
    return yield* withAppMutationLock(
      { id: "global-policy", root: policy },
      withAppMutationLock({ id: "global", root: paths.root }, Effect.exit(Effect.scoped(body))).pipe(
        Effect.provideService(HeldGlobalPolicy, { policy, root }),
      ),
      { lockRoot: dirname(policy) },
    );
  });
  const outcome = yield* coordinate.pipe(
    mapFailures(
      (cause) =>
        new GlobalAppError({
          operation: "coordination",
          message:
            cause instanceof AppLockTimeoutError
              ? "Another command is changing the global app."
              : "Unable to coordinate changes to the global app.",
          remediation: cause.remediation,
          cause,
        }),
    ),
  );
  return yield* outcome;
});
