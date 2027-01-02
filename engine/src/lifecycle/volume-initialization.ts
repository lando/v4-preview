import { GLOBAL_CACHE_OWNER } from "@lando/container-runtime/volume-ownership";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError } from "@lando/sdk/errors";
import type { AppPlanBase, VolumeCreationFact } from "@lando/sdk/schema";
import { planDataId } from "@lando/sdk/schema";
import { type ApplyOptions, type RuntimeProvider, StateStore } from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { type Context, Effect, Option } from "effect";
import { rememberCreatedVolume } from "./created-volumes.ts";
import { coordinatedVolume } from "./volume-coordination.ts";
import { sameVolumeIdentity, sameVolumeLocation, volumeLockTierFor } from "./volume-location.ts";

// A created volume that cannot be re-verified fails the apply instead of starting services on a
// generation that would stay ineligible for seeding with no visible cause.
const unverifiedCreation = (providerId: string) =>
  new ProviderInternalError({
    providerId,
    operation: "record-volume-creation",
    message: "Created volume identity could not be verified before recording its creation receipt.",
    remediation:
      "Inspect the volume before retrying; this generation remains ineligible for seeding without verified creation evidence.",
  });

export const recordCreatedVolume = Effect.fn("Lifecycle.recordCreatedVolume")(
  function* (
    provider: Pick<Context.Service.Shape<typeof RuntimeProvider>, "id" | "locateVolume">,
    plan: AppPlanBase,
    fact: VolumeCreationFact,
  ) {
    const store = yield* Effect.serviceOption(StateStore);
    if (Option.isNone(store)) return;
    const appOwnerRoot = plan.identity?.appRoot ?? plan.root;
    for (const plannedStore of plan.stores) {
      if (plannedStore.name !== fact.nativeName) continue;
      const expectedOwnerRoot =
        plannedStore.scope === "global" && plannedStore.kind === "cache" ? GLOBAL_CACHE_OWNER : appOwnerRoot;
      if (fact.ownerRoot !== expectedOwnerRoot) continue;
      const ref = { app: planDataId(plan), store: plannedStore.name, scope: plannedStore.scope };
      const binding = yield* coordinatedVolume(plan, plannedStore.name);
      const observed = yield* provider.locateVolume(ref);
      const identity = observed.identity;
      if (
        identity?.origin !== "created" ||
        !sameVolumeLocation(observed, identity) ||
        (binding !== undefined && !sameVolumeLocation(binding, identity)) ||
        (binding?.identity !== undefined && !sameVolumeIdentity(binding.identity, identity)) ||
        identity.nativeName !== fact.nativeName ||
        identity.generation !== fact.generation ||
        identity.ownerRoot !== fact.ownerRoot
      )
        return yield* Effect.fail(unverifiedCreation(provider.id));
      // Shared for global caches: the creating activation already holds the key (exclusive when
      // the cache was absent), and the receipt bucket serializes its own write.
      const tier = volumeLockTierFor(plan, plannedStore);
      const lockMode =
        plannedStore.scope === "global" && plannedStore.kind === "cache"
          ? ("shared" as const)
          : ("exclusive" as const);
      yield* withPhysicalVolumeLock(
        store.value,
        {
          key: identity.coordinationKey,
          name: identity.nativeName,
          ...(tier === undefined ? {} : { tier }),
          mode: lockMode,
          resource: `volume ${identity.nativeName}`,
        },
        Effect.gen(function* () {
          const located = yield* provider.locateVolume(ref);
          const current = located.identity;
          if (!current || !sameVolumeLocation(located, current) || !sameVolumeIdentity(current, identity))
            return yield* Effect.fail(unverifiedCreation(provider.id));
          const initialization = yield* volumeInitialization(store.value, current);
          const recorded = yield* Effect.uninterruptible(initialization.recordCreation);
          if (!recorded) {
            return yield* Effect.fail(
              new ProviderInternalError({
                providerId: provider.id,
                operation: "record-volume-creation",
                message: "Verified volume creation receipt was rejected by concurrent initialization state.",
                remediation: "Inspect durable volume state before retrying; do not seed this generation.",
              }),
            );
          }
          yield* rememberCreatedVolume(current);
        }),
      );
    }
  },
  (effect, provider) =>
    effect.pipe(
      mapFailures((cause) =>
        cause instanceof ProviderInternalError && cause.operation === "record-volume-creation"
          ? cause
          : new ProviderInternalError({
              providerId: provider.id,
              operation: "record-volume-creation",
              message: "Could not persist verified volume creation evidence.",
              remediation: storeErrorRemediation(
                cause,
                "The volume remains ineligible for seeding; inspect durable state before retrying.",
              ),
              cause,
            }),
      ),
    ),
);

export const volumeCreationRecorder = Effect.fn("Lifecycle.volumeCreationRecorder")(function* (
  provider: Pick<Context.Service.Shape<typeof RuntimeProvider>, "id" | "locateVolume">,
  plan: AppPlanBase,
) {
  const services = yield* Effect.context<never>();
  const recorder: NonNullable<ApplyOptions["onVolumeCreated"]> = (fact) =>
    recordCreatedVolume(provider, plan, fact).pipe(Effect.provide(services));
  return recorder;
});
