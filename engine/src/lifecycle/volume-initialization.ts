import { GLOBAL_CACHE_OWNER } from "@lando/container-runtime/volume-ownership";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError } from "@lando/sdk/errors";
import type { AppPlanBase, VolumeCreationFact, VolumeIdentity } from "@lando/sdk/schema";
import { planDataId } from "@lando/sdk/schema";
import { type ApplyOptions, type RuntimeProvider, StateStore } from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { type Context, Effect, Option } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { volumeLockTierFor } from "./volume-location.ts";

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
      const observed = yield* provider.locateVolume(ref);
      const identity = observed.identity;
      if (
        identity?.origin !== "created" ||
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
          const current = (yield* provider.locateVolume(ref)).identity;
          if (
            !current ||
            current.coordinationKey !== identity.coordinationKey ||
            current.nativeName !== fact.nativeName ||
            current.generation !== identity.generation ||
            current.ownerRoot !== identity.ownerRoot ||
            current.origin !== "created"
          )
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

export const retireCreatedVolume = Effect.fn("Lifecycle.retireCreatedVolume")(function* (
  identity: VolumeIdentity,
) {
  const store = yield* Effect.serviceOption(StateStore);
  if (Option.isNone(store)) return false;
  const initialization = yield* volumeInitialization(store.value, identity);
  return yield* initialization.retire;
});

export const retireDeletedVolumeInitialization = Effect.fn("Lifecycle.retireDeletedVolumeInitialization")(
  function* (identity: VolumeIdentity) {
    const retired = yield* retireCreatedVolume(identity).pipe(Effect.catch(() => Effect.succeed(false)));
    if (retired) return;
    yield* publishCommandWarnings([
      {
        code: "LANDO_VOLUME_INITIALIZATION_RETIRE_FAILED",
        message: `Could not retire the initialization receipt for deleted volume ${identity.nativeName}.`,
        context: { volume: identity.nativeName },
      },
    ]);
  },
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
