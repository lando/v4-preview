import { findAppRoot } from "@lando/landofile/discovery";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { AppCheckpointConflictError } from "@lando/sdk/errors";
import {
  type AppIdentity,
  type AppPlanBase,
  type AppliedAppPlan,
  planAppIdentity,
  planDataId,
  plannedFileSyncSessions,
} from "@lando/sdk/schema";
import { RuntimeCwd, RuntimeProvider, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect } from "effect";
import { reloadAppliedTargetAsDesired, userAppRef, withResolvedCwd } from "../landofile/app-resolution.ts";
import { finishInterruptedRestores } from "../lifecycle/interrupted-restores.ts";
import {
  ActiveLocatedVolumes,
  type VolumeCoordination,
  activeLocatedVolumes,
  withPlanVolumeCoordination,
} from "../lifecycle/volume-coordination.ts";
import type { LocatedPlanVolume } from "../lifecycle/volume-location.ts";
import { resolveAppIdentity } from "../planner/app-identity.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { type PreparedRuntimeProvider, prepareProvider } from "../providers/prepared.ts";
import { readJournal } from "./accelerated-start-journal.ts";
import { appLockTarget, withAppMutationLock } from "./app-mutation-lock.ts";
import { appliedStateTarget } from "./applied-state-target.ts";
import { type CheckpointStore, checkpointSqliteTargets, sqlParticipant } from "./checkpoint-stores.ts";
import { type CheckpointAction, requireWorktreeCheckpoint } from "./worktree-seed-guard.ts";

export const checkpointOwner = Effect.fn("AppCheckpoint.owner")(function* () {
  return yield* resolveAppIdentity((yield* findAppRoot()) ?? (yield* discoveryCwd()));
});

export const withCheckpointOwnerLock = <A, E, R>(owner: AppIdentity, body: Effect.Effect<A, E, R>) =>
  withAppMutationLock({ kind: "user", id: owner.ownerKey, root: owner.appRoot }, body);

export type CheckpointTarget = {
  readonly plan: AppliedAppPlan;
  readonly provider: PreparedRuntimeProvider;
};

/** Read once after confirmation, only for restores that select a server database. */
export const desiredCheckpointPlan = Effect.fn("AppCheckpoint.desiredPlan")(function* ({
  plan,
  provider,
}: CheckpointTarget) {
  const { plan: desired } = yield* reloadAppliedTargetAsDesired(
    { phase: "applied", plan, root: plan.root, app: userAppRef(plan) },
    {
      purpose: "existing",
      readOnly: true,
      capabilities: { placed: { provider: plan.provider, capabilities: provider.capabilities } },
    },
  );
  const owner = planAppIdentity(plan);
  const current = planAppIdentity(desired);
  if (
    current.appRoot !== owner.appRoot ||
    current.ownerKey !== owner.ownerKey ||
    (owner.dataRoot !== undefined && current.dataRoot !== owner.dataRoot) ||
    planDataId(desired) !== planDataId(plan) ||
    desired.provider !== plan.provider
  )
    return yield* new AppCheckpointConflictError({
      message: "The Landofile no longer selects the applied app's data.",
      reason: "data-identity",
      remediation: "Check the app and provider, then apply the intended configuration before retrying.",
    });
  return desired;
});

const unsafeSuspension = (plan: AppPlanBase) =>
  new AppCheckpointConflictError({
    reason: "accelerated-file-sync",
    message: `Cannot safely suspend services at ${plan.root} while accelerated file sync is active or unverified.`,
    remediation:
      "Finish any pending start. Set `appMount.accelerate: false` on accelerated services in this app, then run `lando start` to apply ordinary bind mounts before retrying.",
  });

export const requireOrdinarySuspensionPlan = Effect.fnUntraced(function* (plan: AppPlanBase) {
  const { pending } = yield* readJournal(userAppRef(plan));
  if (
    (pending !== null && pending.phase !== "completed") ||
    plan.fileSync.length > 0 ||
    plannedFileSyncSessions(plan)?.length !== 0
  )
    return yield* unsafeSuspension(plan);
});

export const requireOrdinarySuspensionRuntime = Effect.fnUntraced(function* ({
  plan,
  provider,
}: CheckpointTarget) {
  const sync = yield* provider.inspectAppliedFileSync?.(plan) ?? Effect.succeed(undefined);
  if (sync !== undefined && sync.status !== "ordinary") return yield* unsafeSuspension(plan);
});

export const withCheckpointTarget = Effect.fn("AppCheckpoint.withTarget")(function* <A, E, R>(
  owner: AppIdentity,
  action: CheckpointAction,
  body: (target: CheckpointTarget) => Effect.Effect<A, E, R>,
) {
  const verifySeed = yield* requireWorktreeCheckpoint(owner, action);
  const registry = yield* RuntimeProviderRegistry;
  const plan = yield* registry.resolveAppliedPlan(owner.appRoot, undefined, "exact");
  if (plan === undefined || planAppIdentity(plan).ownerKey !== owner.ownerKey)
    return yield* new AppCheckpointConflictError({
      reason: "app-not-applied",
      message: "No applied app owns the stores at this root.",
      remediation: "Run `lando start` in the app before capturing or restoring its stores.",
    });
  if (appLockTarget(plan).kind !== "user")
    return yield* new AppCheckpointConflictError({
      reason: "unsupported-app-kind",
      message: "Only user apps can capture or restore durable checkpoints.",
      remediation: "Run this command in a user app, not in a scratch workspace or the global app.",
    });
  const resolved = yield* appliedStateTarget(plan);
  const selected = yield* registry.select(plan);
  yield* requireOwningEngine(selected, resolved.app.kind, [plan], "before-preparation");
  yield* requireOrdinarySuspensionPlan(plan);
  const provider = yield* prepareProvider(selected);
  yield* requireOwningEngine(provider, resolved.app.kind, [plan]);
  if (verifySeed !== undefined) yield* verifySeed(plan, provider);
  yield* requireOrdinarySuspensionRuntime({ plan, provider });
  return yield* withResolvedCwd(
    owner.appRoot,
    Effect.suspend(() => body({ plan, provider })).pipe(
      Effect.provideService(RuntimeProvider, provider),
      Effect.provideService(RuntimeCwd, owner.appRoot),
    ),
  );
});

type CoordinatedCheckpoint = CheckpointTarget & {
  readonly volumes: readonly LocatedPlanVolume[];
  readonly verify: VolumeCoordination["verify"];
};

export type LockedCheckpoint = CoordinatedCheckpoint & {
  /** After admission, before observing a database, opening a SQLite writer, or suspending holders. */
  readonly settle: ReturnType<typeof settleCheckpointVolumes>;
};

const settleCheckpointVolumes = Effect.fn("AppCheckpoint.settleVolumes")(function* (
  { plan, provider, volumes, verify }: CoordinatedCheckpoint,
  inventory: readonly CheckpointStore[],
) {
  const stateStore = yield* StateStore;
  const pending: LocatedPlanVolume[] = [];
  for (const volume of volumes) {
    if ((yield* readVolumePublication(stateStore, volume.locator.coordinationKey)) !== null)
      pending.push(volume);
  }
  if (pending.length === 0) return;

  // A swap can replace sibling SQLite files too. Take their command locks before any writer opens.
  const physical = new Set(pending.map(({ ref }) => ref.store));
  const sqlite = checkpointSqliteTargets(plan, inventory, physical);
  const settle = verify.pipe(
    Effect.andThen(
      finishInterruptedRestores({
        provider,
        stateStore,
        plans: [plan],
        // Only activation can check the recovered data's version before bringing a live holder back.
        returning: new Set(),
      }).pipe(Effect.provideService(ActiveLocatedVolumes, pending)),
    ),
    Effect.andThen(verify),
  );
  return yield* sqlite.length > 0 ? (yield* sqlParticipant()).withCaptureLocks(sqlite, settle) : settle;
});

export const withCheckpointVolumes = Effect.fn("AppCheckpoint.withVolumes")(function* <A, E, R>(
  target: CheckpointTarget,
  {
    stores,
    inventory,
  }: { readonly stores: readonly CheckpointStore[]; readonly inventory: readonly CheckpointStore[] },
  body: (locked: LockedCheckpoint) => Effect.Effect<A, E, R>,
) {
  const { plan, provider } = target;
  const app = planDataId(plan);
  const names = new Set(stores.flatMap(({ physical }) => physical ?? []));
  const selected = plan.stores.filter(({ name }) => names.has(name));
  return yield* withPlanVolumeCoordination({
    plan: { ...plan, stores: selected },
    provider,
    stateStore: yield* StateStore,
    body: Effect.fnUntraced(function* ({ verify, locators }: VolumeCoordination) {
      const keys = new Set(locators.map(({ coordinationKey }) => coordinationKey));
      const volumes = (yield* activeLocatedVolumes).filter(
        ({ ref, locator }) =>
          ref.app === app &&
          keys.has(locator.coordinationKey) &&
          selected.some(({ name, scope }) => name === ref.store && scope === ref.scope),
      );
      for (const name of names) {
        const location = volumes.find(({ ref }) => ref.store === name)?.locator;
        if (location?.identity === undefined || location.identity.ownerRoot !== plan.root)
          return yield* new AppCheckpointConflictError({
            reason: "volume-unproven",
            message: `Volume ${name} could not be proven to belong to this app.`,
            remediation: "Inspect the app's data volumes and confirm their ownership before retrying.",
          });
      }
      yield* verify;
      const coordinated = { ...target, verify, volumes };
      return yield* body({ ...coordinated, settle: settleCheckpointVolumes(coordinated, inventory) });
    }),
  });
});
