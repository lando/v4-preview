import { engineIdentityId } from "@lando/container-runtime/engine-identity";
import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import type { DestroyAppOptions, DestroyAppResult } from "@lando/sdk/app";
import {
  enginePlacementMismatch,
  isPodmanStorageIdentity,
  readCurrentEngine,
} from "@lando/sdk/engine-placement";
import { type AppPlacementError, ProviderUnavailableError } from "@lando/sdk/errors";
import { type AppRef, type AppliedAppPlan, type EngineIdentity, planAppIdentity } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { routeOwnerFromPlan } from "../lifecycle/route-owner.ts";
import {
  type RouteWithdrawalMode,
  reconcileDestroyedOwnerNetworks,
  withdrawOwnerRoutes,
} from "../lifecycle/route-withdrawal.ts";
import { TeardownProvider, requireOwningEngine } from "../providers/app-placement.ts";
import { matchesAppPlanIdentity } from "../providers/app-plan-identity.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { requireNoRetainedFileSync } from "./accelerated-start-disposal.ts";
import { hasConnectedInventory } from "./connected-inventory.ts";
import type { TeardownPlan } from "./destroy-plan.ts";
import { ownedCleanupChanged, prepareOwnedResourceTeardown } from "./owned-resource-teardown.ts";
import {
  checkOwnedRecordsRetirement,
  forgetOwnedRecords,
  unknownStorageRetirement,
} from "./ownership-retirement.ts";
import { retainForeignArtifacts } from "./retain-foreign-artifacts.ts";

/** An explicit teardown retires foreign claims; only independently owned inventory can be cleaned. */
export const forgetScopedAppliedTeardown = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
  options: DestroyAppOptions,
  managedOwner?: TeardownPlan["managedOwner"],
) {
  const explicit = yield* TeardownProvider;
  if (explicit === undefined || target.plan.provider !== explicit) return undefined;
  const registry = yield* RuntimeProviderRegistry;
  const recorded = yield* registry.readAppliedPlanStrict(target.plan);
  if (
    recorded?.provider !== explicit ||
    recorded.id !== target.plan.id ||
    planAppIdentity(recorded).appRoot !== target.root ||
    !matchesAppPlanIdentity(recorded, target.app)
  )
    return undefined;
  const provider = yield* registry.select(explicit);
  if (provider.id !== explicit) return undefined;
  if (provider.readEngineIdentity === undefined && !isPodmanStorageIdentity(recorded.engineIdentity))
    return undefined;
  if (options.purgeCaches || options.purgeSnapshots) {
    yield* requireOwningEngine(provider, target.app.kind, [recorded]);
    return undefined;
  }
  const placement = yield* observeAppliedRetirement(recorded, provider, target.app.kind);
  if (placement === undefined) return undefined;
  yield* requireNoRetainedFileSync(target.app, recorded);

  const owner = routeOwnerFromPlan(recorded);
  const { forgotten, removed } = yield* retireForeignAppliedTeardown(placement, {
    volumes: options.volumes === true,
    ...(managedOwner?.app.id === target.app.id && managedOwner.app.root === target.root
      ? { retainManaged: managedOwner.retain }
      : {}),
    withdraw: (mode) => withdrawOwnerRoutes(owner, mode),
    reconcile: reconcileDestroyedOwnerNetworks(owner),
  });
  return {
    app: recorded.name,
    outcome: forgotten || (removed !== undefined && ownedCleanupChanged(removed)) ? "destroyed" : "unchanged",
    servicesDestroyed: removed?.servicesRemoved ?? [],
    dataVolumesRemoved: (removed?.volumesRemoved.data ?? 0) > 0,
    cacheVolumesRemoved: (removed?.volumesRemoved.cache ?? 0) > 0,
    snapshotsRemoved: 0,
    ...(removed?.skipped === undefined ? {} : { skipped: removed.skipped }),
  } satisfies DestroyAppResult;
});

type AppliedRetirement = {
  readonly plan: AppliedAppPlan;
  readonly provider: RuntimeProviderShape;
  readonly current: EngineIdentity | undefined;
  readonly mismatch: AppPlacementError;
  readonly kind: AppRef["kind"];
};

export const observeAppliedRetirement = Effect.fnUntraced(function* (
  plan: AppliedAppPlan,
  provider: RuntimeProviderShape,
  kind: AppRef["kind"],
) {
  const current = yield* readCurrentEngine(provider);
  const mismatch = enginePlacementMismatch({
    provider: {
      id: provider.id,
      engineIdentity: current,
      requiresStorageMarker: provider.readEngineIdentity !== undefined,
    },
    kind,
    records: [plan],
  });
  return mismatch === undefined
    ? undefined
    : ({ plan, provider, current, kind, mismatch } satisfies AppliedRetirement);
});

const validateRetirableStorage = (plan: AppliedAppPlan, current: EngineIdentity | undefined) => {
  if (!isPodmanStorageIdentity(current) && isPodmanStorageIdentity(plan.engineIdentity))
    return Effect.fail(unknownStorageRetirement(plan.provider));
  if (current !== undefined && current.fingerprint === plan.engineIdentity?.fingerprint)
    return Effect.fail(
      new ProviderUnavailableError({
        providerId: plan.provider,
        operation: "forget-applied-record",
        message: "The recorded Podman engine is now connected. Lando kept its applied record.",
        remediation: "Run the destroy command again so it can clean up on the owning engine.",
      }),
    );
  return Effect.succeed(current);
};

/** An unreadable marker is not positive evidence that a bound record is foreign. */
export const requireRetirableStorage = Effect.fnUntraced(function* (
  plan: AppliedAppPlan,
  provider: RuntimeProviderShape,
) {
  return yield* validateRetirableStorage(plan, yield* readCurrentEngine(provider));
});

/** Explicit retirement can drop this receipt without opening a native cleanup session. */
export const forgetUnverifiedAppliedRecord = Effect.fn("AppPlacement.forgetUnverifiedRecord")(function* (
  plan: AppliedAppPlan,
  provider: RuntimeProviderShape,
  expected: EngineIdentity | undefined,
) {
  const recheck = recheckRetirement({ plan, provider, current: expected });
  yield* recheck;
  return yield* forgetAppliedRecord(plan, expected, recheck);
});

const recheckRetirement = Effect.fnUntraced(function* ({
  plan,
  provider,
  current,
}: Pick<AppliedRetirement, "plan" | "provider" | "current">) {
  const observed = yield* requireRetirableStorage(plan, provider);
  if (observed?.fingerprint !== current?.fingerprint) return yield* unknownStorageRetirement(plan.provider);
});

export const retireForeignAppliedTeardown = Effect.fnUntraced(function* (
  placement: AppliedRetirement,
  options: {
    readonly volumes: boolean;
    readonly withdraw: (mode: RouteWithdrawalMode) => ReturnType<typeof withdrawOwnerRoutes>;
    readonly reconcile: ReturnType<typeof reconcileDestroyedOwnerNetworks>;
    readonly retainManaged?: Effect.Effect<void>;
  },
) {
  const { plan, provider, current, kind } = placement;
  const { appRoot: root, ownerKey } = planAppIdentity(plan);
  const appIds = [plan.id];
  const owner = { providerId: plan.provider, root, appIds, current };
  yield* validateRetirableStorage(plan, current);
  yield* checkOwnedRecordsRetirement(owner);

  const storage =
    provider.readEngineIdentity !== undefined &&
    current !== undefined &&
    (yield* hasConnectedInventory({ providerId: plan.provider, root, appId: plan.id, identity: current }))
      ? { providerId: plan.provider, identity: current }
      : undefined;
  if (storage === undefined && kind === "global" && options.volumes) return yield* placement.mismatch;
  const prepared =
    storage === undefined
      ? undefined
      : yield* prepareOwnedResourceTeardown(
          [{ providerId: plan.provider, appRoot: root, ownerKey, appIds }],
          root,
          { volumes: options.volumes },
          { owner: { kind, id: plan.id }, forgetForeign: true, priorStorage: () => storage },
        );
  if (prepared?.recordOnly(plan.provider, plan.id)) return yield* unknownStorageRetirement(plan.provider);
  yield* recheckRetirement(placement);
  const withdrawal = yield* withTeardownStorage(
    storage,
    options.withdraw(prepared === undefined ? "routes-only" : "defer-networks"),
  );
  yield* recheckRetirement(placement);
  yield* retainForeignArtifacts(root, plan.provider, appIds);
  yield* recheckRetirement(placement);
  yield* options.retainManaged ?? Effect.void;
  const forgotten = yield* forgetAppliedRecord(plan, current, recheckRetirement(placement));
  if (prepared === undefined) return { forgotten, withdrawal, removed: undefined };
  // The foreign plan must be gone before the provider checks an inventory member's applied receipt.
  yield* recheckRetirement(placement);
  const removed = yield* prepared.cleanup;
  if (withdrawal.kind === "withdrawn") yield* withTeardownStorage(storage, options.reconcile);
  return { forgotten, withdrawal, removed };
});

const forgetAppliedRecord = Effect.fnUntraced(function* (
  plan: AppliedAppPlan,
  current: EngineIdentity | undefined,
  recheck: Effect.Effect<void, ProviderUnavailableError>,
) {
  const registry = yield* RuntimeProviderRegistry;
  const root = planAppIdentity(plan).appRoot;
  // Keep the applied record as the retry anchor if inventory retirement fails.
  const inventory = yield* forgetOwnedRecords({
    providerId: plan.provider,
    root,
    appIds: [plan.id],
    current,
    binding: "exact",
  });
  yield* recheck;
  const result = yield* registry.pruneAppliedPlan?.(plan.provider, {
    appId: plan.id,
    appRoot: root,
  }) ?? Effect.succeed(undefined);
  if (
    result?.status === "protected" ||
    (result?.status !== "removed" && (yield* registry.readAppliedPlanStrict(plan)) !== undefined)
  )
    return yield* new ProviderUnavailableError({
      providerId: plan.provider,
      operation: "forget-applied-record",
      message:
        result?.status === "protected"
          ? result.failure.message
          : "The provider could not forget the applied record.",
      remediation:
        result?.status === "protected"
          ? result.failure.remediation
          : "Restore the original engine and provider before retrying.",
    });
  if (result?.status === "removed" && !inventory)
    yield* publishCommandWarnings([
      {
        code: "LANDO_ENGINE_RECORDS_FORGOTTEN",
        message:
          plan.engineIdentity === undefined
            ? `Forgot Lando's unbound applied record for ${plan.id} at ${root}.`
            : `Forgot Lando's applied record for ${plan.id} at ${root} on engine ${engineIdentityId(plan.engineIdentity)} at ${plan.engineIdentity.endpoint}.`,
        remediation: "This record did not authorize removing any native resources.",
        context: {
          providerId: plan.provider,
          root,
          engine: plan.engineIdentity?.fingerprint ?? "unverified",
          endpoint: plan.engineIdentity?.endpoint ?? "unknown endpoint",
          resources: "",
        },
      },
    ]);
  return result?.status === "removed" || inventory;
});
