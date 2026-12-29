import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type AppPlanBase, type VolumeCreationFact, planAppIdentity, planDataId } from "@lando/sdk/schema";
import type { ProviderError, RuntimeProviderShape } from "@lando/sdk/services";
import { Context, Effect, Ref } from "effect";
import type { SeedMountParents, SeedRoots } from "./seed-mount-parents.ts";

const seedVolumePreparation = Symbol("container-runtime.seedVolumePreparation");

/** Enumerable so the provider assembly and registry wrappers can spread it without exposing a named API. */
export const markSeedVolumePreparation = (operations: object): void => {
  Object.assign(operations, { [seedVolumePreparation]: true });
};

type SeedBarrier = {
  readonly plan: AppPlanBase;
  readonly wholeVolumes: ReadonlySet<string>;
  readonly seed: (facts: readonly VolumeCreationFact[]) => Effect.Effect<void, ProviderError>;
};

const SeedBarrier = Context.Reference<(SeedBarrier & SeedRoots) | undefined>(
  "@lando/container-runtime/SeedBarrier",
  {
    defaultValue: () => undefined,
  },
);

/** An empty map still means every import in this pre-start copy must prove emptiness. */
export const SeedingVolumes = Context.Reference<ReadonlyMap<string, SeedMountParents> | undefined>(
  "@lando/container-runtime/SeedingVolumes",
  {
    defaultValue: () => undefined,
  },
);

export const seedPreparationRefused = (providerId: string, message: string) =>
  new ProviderUnavailableError({
    providerId,
    operation: "prepare-worktree-seed",
    message,
    remediation:
      "Seed into a new, unused worktree with a provider that can prepare volumes before starting services.",
  });

export const requireSeedVolumePreparation = (provider: RuntimeProviderShape) =>
  seedVolumePreparation in provider && provider[seedVolumePreparation] === true
    ? Effect.void
    : Effect.fail(
        seedPreparationRefused(
          provider.id,
          "This provider cannot prepare worktree volumes without starting services.",
        ),
      );

/** This preparation apply does not schedule services. The caller decides whether to launch afterwards. */
export const withSeedVolumePreparation = <A, E, R>(barrier: SeedBarrier, apply: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const reached = yield* Ref.make(false);
    const parents = new Map<string, SeedMountParents>();
    const result = yield* apply.pipe(
      Effect.provideService(SeedBarrier, {
        ...barrier,
        parents,
        seed: (facts) =>
          barrier.seed(facts).pipe(
            Effect.provideService(SeedingVolumes, parents),
            Effect.tap(() => Ref.set(reached, true)),
          ),
      }),
    );
    if (!(yield* Ref.get(reached)))
      return yield* seedPreparationRefused(
        barrier.plan.provider,
        "The provider did not invoke the pre-start seed barrier.",
      );
    return result;
  });

export const seedBarrierFor = Effect.fnUntraced(function* (plan: AppPlanBase, providerId: string) {
  const barrier = yield* SeedBarrier;
  if (barrier === undefined) return undefined;
  const expected = planAppIdentity(barrier.plan);
  const actual = planAppIdentity(plan);
  if (
    providerId !== barrier.plan.provider ||
    plan.provider !== barrier.plan.provider ||
    plan.id !== barrier.plan.id ||
    planDataId(plan) !== planDataId(barrier.plan) ||
    actual.appRoot !== expected.appRoot ||
    actual.ownerKey !== expected.ownerKey ||
    actual.dataRoot !== expected.dataRoot
  )
    return yield* seedPreparationRefused(
      providerId,
      "A worktree seed barrier cannot be used for a different app.",
    );
  return barrier;
});
