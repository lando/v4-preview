import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { AppCheckpointConflictError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppIdentity,
  type AppPlanBase,
  VolumeIdentity,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import {
  type ExecTarget,
  type RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { readVolumeInitialization } from "@lando/state-store/volume-initialization";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import { Context, Effect, Schema, Stream } from "effect";
import { coordinatedVolume } from "../lifecycle/volume-coordination.ts";
import { sameVolumeLocation } from "../lifecycle/volume-location.ts";
import { appliedAppPlan } from "../services/execution-identity.ts";
import { activeEventStep } from "./event-invocation.ts";
import {
  type ProvisionIntent,
  SeedProof,
  provisionAdvice,
  readProvision,
  sameProvision,
  worktreeDataConflict,
} from "./worktree-provision.ts";
import { seedBinding } from "./worktree-request.ts";

const blocked = (plan: AppPlanBase, remediation: string, cause?: unknown) =>
  new ProviderUnavailableError({
    providerId: plan.provider,
    operation: "activate-worktree",
    message: "Worktree creation is unfinished. Lando cannot safely start a writer.",
    remediation,
    cause,
  });

const sameIdentity = Schema.toEquivalence(VolumeIdentity);
const sameProof = Schema.toEquivalence(SeedProof);

type ProofSource =
  | { readonly phase: "writing"; readonly fresh: ReadonlySet<string> }
  | { readonly phase: "writing" | "seeded"; readonly fresh?: never }
  | {
      readonly phase: "writing" | "seeded";
      readonly provider: Pick<RuntimeProviderShape, "locateVolume">;
      readonly operation: "exec" | "checkpoint";
    };

/** Compare the generation and initialization claim, not the mutable checkpoint-image hold. */
export const seedProof = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  names: readonly string[],
  source: ProofSource,
) {
  const store = yield* StateStore;
  const refuse = (cause?: unknown) =>
    blocked(plan, storeErrorRemediation(cause, provisionAdvice[source.phase]), cause);
  const claims = [];
  const generations = [];
  const stores = names.toSorted();
  for (const name of stores) {
    const planned = plan.stores.find((entry) => entry.name === name);
    if (planned?.kind !== "data" || planned.scope === "global") return yield* refuse();
    const locator = yield* "provider" in source
      ? source.provider
          .locateVolume({ app: planDataId(plan), store: name, scope: planned.scope }, { metadataOnly: true })
          .pipe(mapFailures(refuse))
      : coordinatedVolume(plan, name);
    const identity = locator?.identity;
    if (
      locator === undefined ||
      locator.presence === "absent" ||
      identity?.origin !== "created" ||
      !sameVolumeLocation(locator, identity) ||
      identity.ownerRoot !== planAppIdentity(plan).appRoot
    )
      return yield* refuse();
    if ("operation" in source && source.operation === "checkpoint")
      yield* requireExclusiveVolumeLock(identity.coordinationKey).pipe(mapFailures(refuse));
    const receipt = yield* readVolumeInitialization(store, identity.coordinationKey).pipe(
      mapFailures(refuse),
    );
    const fresh = "fresh" in source && source.fresh.has(name);
    if (
      receipt?.root !== "initialized" ||
      !sameIdentity(receipt.identity, identity) ||
      receipt.sharedRoot !== undefined ||
      receipt.state._tag !== (fresh ? "fresh" : "seeded")
    )
      return yield* refuse();
    generations.push([name, identity.coordinationKey, identity.nativeName, identity.generation]);
    claims.push(receipt.state._tag === "seeded" ? receipt.state.operationId : null);
  }
  return {
    generations: sha256Hex(JSON.stringify(generations)),
    proof: { stores, digest: sha256Hex(JSON.stringify([generations, claims])) },
  };
});

const verifySeedProof = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  expected: SeedProof,
  source: ProofSource,
) {
  const { proof } = yield* seedProof(plan, expected.stores, source);
  if (!sameProof(proof, expected)) return yield* blocked(plan, provisionAdvice[source.phase]);
});

type Launch = {
  readonly plan: AppPlanBase;
  readonly proof: SeedProof;
} & (
  | { readonly fresh: ReadonlySet<string> }
  | { readonly intent: ProvisionIntent; readonly phase: "writing" | "seeded" }
);
const SeedLaunch = Context.Reference<Launch | undefined>("@lando/engine/WorktreeSeedLaunch", {
  defaultValue: () => undefined,
});

export const withSeedLaunch = <A, E, R>(launch: Launch, body: Effect.Effect<A, E, R>) =>
  body.pipe(Effect.provideService(SeedLaunch, launch));

type ExistingCommand = {
  readonly registry: RuntimeProviderRegistry["Service"];
  readonly provider: RuntimeProviderShape;
  readonly target: ExecTarget;
};

const admitWriter = Effect.fnUntraced(function* (plan: AppPlanBase, exec?: ExistingCommand) {
  const root = planAppIdentity(plan).appRoot;
  const pending = yield* readProvision(root);
  const launch = yield* SeedLaunch;
  if (pending === null) {
    if (launch !== undefined && planAppIdentity(launch.plan).appRoot === root)
      return yield* blocked(plan, provisionAdvice.writing);
    return undefined;
  }
  if (pending.appRoot !== root || pending.phase === "staged")
    return yield* blocked(plan, provisionAdvice[pending.phase]);
  if (launch === undefined && pending.phase === "seeded" && exec !== undefined) {
    const applied = yield* appliedAppPlan(exec.registry, plan).pipe(
      Effect.catchTag("NoProviderInstalledError", () => Effect.fail(blocked(plan, provisionAdvice.seeded))),
    );
    if (
      applied === undefined ||
      exec.target.app !== applied.id ||
      applied.services[exec.target.service] === undefined ||
      seedBinding(applied) !== pending.target
    )
      return yield* blocked(plan, provisionAdvice.seeded);
    yield* verifySeedProof(applied, pending.proof, {
      phase: pending.phase,
      provider: exec.provider,
      operation: "exec",
    });
    return undefined;
  }
  if (
    launch === undefined ||
    planAppIdentity(launch.plan).appRoot !== root ||
    plan.id !== launch.plan.id ||
    plan.provider !== launch.plan.provider
  )
    return yield* blocked(plan, provisionAdvice[pending.phase]);
  if ("fresh" in launch) {
    if (pending.phase !== "writing") return yield* blocked(plan, provisionAdvice[pending.phase]);
    return { ...launch, phase: pending.phase };
  }
  if (
    launch.phase !== pending.phase ||
    !sameProvision(pending, launch.intent) ||
    (pending.phase === "seeded" && !sameProof(pending.proof, launch.proof))
  )
    return yield* blocked(plan, provisionAdvice[pending.phase]);
  return launch;
});

export type CheckpointAction = "create" | "restore";

/** Only a same-app event of the final launch may reenter its app and volume locks. */
export const requireWorktreeCheckpoint = Effect.fnUntraced(function* (
  owner: AppIdentity,
  action: CheckpointAction,
) {
  const launch = yield* SeedLaunch;
  if (launch === undefined) {
    const conflict = yield* worktreeDataConflict(owner.appRoot);
    if (conflict !== undefined) return yield* new AppCheckpointConflictError(conflict);
    return undefined;
  }
  const { plan } = launch;
  if ("fresh" in launch) return yield* blocked(plan, provisionAdvice.writing);
  const step = yield* activeEventStep;
  if (plan.root !== owner.appRoot || step?.app !== plan.id || step.command !== `app:checkpoint:${action}`)
    return yield* blocked(plan, provisionAdvice[launch.phase]);
  yield* admitWriter(plan);
  return Effect.fnUntraced(function* (applied: AppPlanBase, provider: RuntimeProviderShape) {
    if (seedBinding(applied) !== launch.intent.target || provider.id !== plan.provider)
      return yield* blocked(plan, provisionAdvice[launch.phase]);
    // A filtered checkpoint still needs current evidence for every store in the seed.
    yield* verifySeedProof(applied, launch.proof, { phase: launch.phase, provider, operation: "checkpoint" });
  });
});

export const requireWorktreeOneOff = Effect.fnUntraced(function* (plan: AppPlanBase) {
  // Only final, fully seeded startup can run user event steps.
  const launch = yield* admitWriter(plan);
  if (launch !== undefined && "fresh" in launch) return yield* blocked(plan, provisionAdvice.writing);
});

/** Admission is before recovery or hooks; the returned check runs under the actual launch's volume locks. */
export const requireWorktreeLaunch = Effect.fnUntraced(function* (plan: AppPlanBase) {
  const launch = yield* admitWriter(plan);
  if (launch === undefined) return Effect.void;
  if (plan !== launch.plan) return yield* blocked(plan, provisionAdvice[launch.phase]);
  return verifySeedProof(plan, launch.proof, launch);
});

/** A crash can leave the database running. Exec and SQL clients need no new activation,
 * and SQLite can borrow a stopped service's mounts. Check at execution, not selection. */
export const guardWorktreeCommands = (
  provider: RuntimeProviderShape,
  selected: AppPlanBase,
  {
    store,
    registry,
  }: { readonly store: StateStore["Service"]; readonly registry: RuntimeProviderRegistry["Service"] },
): RuntimeProviderShape => {
  const check = (plan = selected, target?: ExecTarget) =>
    admitWriter(plan, target === undefined ? undefined : { provider, registry, target }).pipe(
      Effect.provideService(StateStore, store),
      Effect.catchTag("StateStoreError", (cause) =>
        Effect.fail(
          blocked(
            plan,
            storeErrorRemediation(
              cause,
              "Restore access to the worktree seed record before running commands.",
            ),
            cause,
          ),
        ),
      ),
    );
  return {
    ...provider,
    exec: (target, command) =>
      check(target.plan, target).pipe(Effect.flatMap(() => provider.exec(target, command))),
    execStream: (target, command) =>
      Stream.unwrap(check(target.plan, target).pipe(Effect.map(() => provider.execStream(target, command)))),
    run: (spec) =>
      spec.mountsFrom?.readOnly === false
        ? check(spec.owner?.plan).pipe(Effect.flatMap(() => provider.run(spec)))
        : provider.run(spec),
  };
};
