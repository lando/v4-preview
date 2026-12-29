import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type VolumeCreationFact,
  VolumeIdentity,
  type VolumeRef,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { DataMover, RuntimeProvider, type RuntimeProviderShape, StateStore } from "@lando/sdk/services";
import { type CheckpointImage, volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect, Exit, Schema } from "effect";
import { compensateFailure, runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";
import { coordinatedVolume } from "../lifecycle/volume-coordination.ts";
import { sameVolumeLocation } from "../lifecycle/volume-location.ts";
import { seedRefused } from "./checkpoint-seed-selection.ts";

const sameIdentity = Schema.toEquivalence(VolumeIdentity);

type SeedVolume = {
  readonly plan: AppPlanBase;
  readonly ref: VolumeRef;
  readonly identity: VolumeIdentity;
};

export const seedVolumeRef = (plan: AppPlanBase, store: string) => {
  const planned = plan.stores.find(({ name }) => name === store);
  return planned === undefined || planned.scope === "global"
    ? Effect.fail(seedRefused(plan.root, "store-unproven", `Store ${store} is not private app data.`))
    : Effect.succeed({ app: planDataId(plan), store, scope: planned.scope } satisfies VolumeRef);
};

const inUse = (volume: SeedVolume) =>
  seedRefused(
    volume.plan.root,
    "volume-active",
    `Stop all services writing to ${volume.ref.store} before seeding.`,
  );

export const ownedSeedSource = Effect.fnUntraced(function* (plan: AppPlanBase, store: string) {
  const ref = yield* seedVolumeRef(plan, store);
  const expected = (yield* coordinatedVolume(plan, store))?.identity;
  if (expected === undefined || expected.ownerRoot !== planAppIdentity(plan).appRoot)
    return yield* seedRefused(
      plan.root,
      "source-volume-unproven",
      `Cannot prove ownership of source volume ${store}.`,
    );
  return { plan, ref, identity: expected };
});

export const quietSeedSource = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  plan: AppPlanBase,
  store: string,
) {
  const source = yield* ownedSeedSource(plan, store);
  yield* verifyQuietSource(provider, source);
  return source;
});

const verifyQuietSource = Effect.fnUntraced(function* (provider: RuntimeProviderShape, volume: SeedVolume) {
  const located = yield* provider.locateVolume(volume.ref);
  if (located.identity === undefined || !sameIdentity(located.identity, volume.identity))
    return yield* seedRefused(
      volume.plan.root,
      "source-volume-changed",
      `Source volume ${volume.ref.store} changed during seeding.`,
    );
  if ((yield* provider.volumeHolders(volume.ref)).some(({ idle }) => idle !== true))
    return yield* inUse(volume);
});

export const freshSeedTarget = Effect.fnUntraced(function* (input: {
  readonly provider: RuntimeProviderShape;
  readonly plan: AppPlanBase;
  readonly store: string;
  readonly facts: readonly VolumeCreationFact[];
}) {
  const { provider, plan, store, facts } = input;
  const ref = yield* seedVolumeRef(plan, store);
  const expected = yield* coordinatedVolume(plan, store);
  const actual = yield* provider.locateVolume(ref);
  const identity = actual.identity;
  const fresh = () =>
    seedRefused(
      plan.root,
      "target-volume-not-fresh",
      `Volume ${store} was not proven freshly created and initialized by this worktree operation.`,
    );
  if (
    expected === undefined ||
    identity === undefined ||
    actual.presence !== "present" ||
    !sameVolumeLocation(expected, identity) ||
    identity.ownerRoot !== planAppIdentity(plan).appRoot ||
    identity.origin !== "created" ||
    !facts.some(
      ({ nativeName, generation, ownerRoot }) =>
        nativeName === identity.nativeName &&
        generation === identity.generation &&
        ownerRoot === identity.ownerRoot,
    )
  )
    return yield* fresh();
  const state = yield* volumeInitialization(yield* StateStore, identity);
  const receipt = yield* state.read;
  if (receipt?.state._tag !== "fresh" || receipt.root !== "initialized" || receipt.sharedRoot !== undefined)
    return yield* fresh();
  if ((yield* provider.volumeHolders(ref)).length > 0)
    return yield* seedRefused(
      plan.root,
      "target-volume-in-use",
      `A container already mounts new worktree volume ${store}.`,
    );
  return { plan, ref, identity, state };
});

type FreshSeedVolume = Effect.Success<ReturnType<typeof freshSeedTarget>>;
export type ClaimedSeedVolume = FreshSeedVolume & { readonly operationId: string };

/** Claim every destination before seeding any; never leave a begun claim looking fresh on failure. */
export const withSeedClaims = <A, E, R>(
  volumes: readonly FreshSeedVolume[],
  checkpointImages: ReadonlyMap<string, CheckpointImage>,
  body: (claims: ReadonlyMap<string, ClaimedSeedVolume>) => Effect.Effect<A, E, R>,
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const claims = new Map<string, ClaimedSeedVolume>();
      const finish = (outcome: "seeded" | "failed") =>
        runAllAndMergeFailures(
          [...claims.values()].map(({ state, operationId, plan, ref }) =>
            state
              .finish({ operationId, outcome })
              .pipe(
                Effect.flatMap((accepted) =>
                  accepted
                    ? Effect.void
                    : Effect.fail(
                        seedRefused(
                          plan.root,
                          "seed-claim-lost",
                          `Initialization claim for ${ref.store} changed.`,
                        ),
                      ),
                ),
              ),
          ),
        );
      const seed = Effect.gen(function* () {
        for (const volume of volumes) {
          const operationId = crypto.randomUUID();
          if (!(yield* volume.state.begin(operationId, checkpointImages.get(volume.ref.store))))
            return yield* seedRefused(
              volume.plan.root,
              "seed-claim-refused",
              `Volume ${volume.ref.store} is not available for initialization.`,
            );
          claims.set(volume.ref.store, { ...volume, operationId });
        }
        return yield* restore(body(claims));
      });
      const result = yield* Effect.exit(
        compensateFailure(
          seed,
          Effect.suspend(() => finish("failed")),
          "cleanup",
        ),
      );
      if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      yield* finish("seeded");
      return result.value;
    }),
  );

/** The mover imports into an existing empty destination. Keep its overwrite confined to this claim. */
export const transferSeedVolume = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  source: SeedVolume,
  target: ClaimedSeedVolume,
) {
  const mover = yield* DataMover;
  const verify = Effect.gen(function* () {
    yield* verifyQuietSource(provider, source);
    const current = (yield* provider.locateVolume(target.ref)).identity;
    const receipt = yield* target.state.read;
    if (
      current === undefined ||
      !sameIdentity(current, target.identity) ||
      receipt?.state._tag !== "in-progress" ||
      receipt.state.operationId !== target.operationId
    )
      return yield* seedRefused(
        target.plan.root,
        "seed-claim-lost",
        `Initialization claim for ${target.ref.store} changed.`,
      );
  }).pipe(
    mapFailures(
      (cause) =>
        new ProviderUnavailableError({
          providerId: provider.id,
          operation: "seed-volume",
          message: cause.message,
          remediation: cause.remediation,
          cause,
        }),
    ),
  );
  return yield* Effect.scoped(
    mover.transfer({
      from: { _tag: "volume", app: source.ref.app, store: source.ref.store },
      to: { _tag: "volume", app: target.ref.app, store: target.ref.store },
      overwrite: true,
    }),
  ).pipe(
    Effect.provideService(RuntimeProvider, {
      ...provider,
      importVolume: (request) =>
        request.target.app === target.ref.app && request.target.store === target.ref.store
          ? verify.pipe(
              Effect.andThen(
                provider.importVolume({
                  ...request,
                  beforeCommit: verify.pipe(Effect.andThen(request.beforeCommit ?? Effect.void)),
                }),
              ),
            )
          : Effect.fail(
              new ProviderUnavailableError({
                providerId: provider.id,
                operation: "seed-volume",
                message: "The volume import target differs from the worktree seed claim.",
                remediation: "Do not reuse a worktree seed authorization for another volume.",
              }),
            ),
    }),
  );
});
