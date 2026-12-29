import { withSeedVolumePreparation } from "@lando/container-runtime/seed-volume-preparation";
import { type AppPlan, planDataId } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import type { CheckpointImage } from "@lando/state-store/volume-initialization";
import { Effect } from "effect";
import type { DesiredAppTarget } from "../landofile/app-resolution.ts";
import { applyActivation } from "../lifecycle/activation-apply.ts";
import type { PreparedCertificates } from "../lifecycle/service-certificates.ts";
import { activeLocatedVolumes } from "../lifecycle/volume-coordination.ts";
import { type SeedCopy, checkLiveSeedSources, seedCopyBarrier } from "./checkpoint-seed-copy.ts";
import { requireCheckpointSeedWriters } from "./checkpoint-seed-image.ts";
import { seedRefused } from "./checkpoint-seed-selection.ts";
import { claimAppDataIdentity } from "./data-identity-claim.ts";

const validateSeedCopies = Effect.fnUntraced(function* ({ input, plan, participant, provider }: SeedCopy) {
  const images = new Map<string, CheckpointImage>();
  if (input.kind !== "checkpoint") return images;
  for (const { target, snapshot } of input.stores) {
    if (target.kind === "volume") {
      if (snapshot.metadata?.family !== undefined)
        return yield* seedRefused(
          plan.root,
          "database-kind-changed",
          `Database checkpoint member ${target.store} cannot be seeded into a generic volume.`,
        );
      continue;
    }
    if (participant === undefined)
      return yield* seedRefused(
        plan.root,
        "snapshot-participant",
        "The database seed participant is unavailable.",
      );
    const admission = yield* participant.validate({
      plan,
      service: target.service,
      store: target.store,
      snapshot,
      seed: true,
    });
    if (admission.kind !== "seed")
      return yield* seedRefused(plan.root, "snapshot-participant", `No seed admission for ${target.store}.`);
    if (target.kind === "sql") {
      const image = snapshot.metadata?.imageIdentity;
      if (image === undefined)
        return yield* seedRefused(
          plan.root,
          "seed-image-missing",
          `No checkpoint image for ${target.service}.`,
        );
      images.set(target.store, { service: target.service, imageId: image });
    }
  }
  yield* requireCheckpointSeedWriters(plan, provider, images);
  return images;
});

/** Under volume coordination, apply the built plan with the barrier that seeds its fresh stores. */
export const applyWorktreeSeed = Effect.fnUntraced(function* <E, R>(
  seed: SeedCopy & {
    readonly prepared: { readonly plan: AppPlan; readonly certificates: PreparedCertificates };
  },
  target: DesiredAppTarget,
  begin: Effect.Effect<void, E, R>,
) {
  const { plan, provider, prepared } = seed;
  const locations = yield* activeLocatedVolumes;
  const existing = locations.find(
    ({ ref, locator, store }) =>
      ref.app === planDataId(plan) && store.scope !== "global" && locator.presence !== "absent",
  );
  if (existing !== undefined)
    return yield* seedRefused(
      target.root,
      "target-volume-exists",
      `Target volume ${existing.ref.store} already exists or its absence cannot be proven.`,
    );
  yield* checkLiveSeedSources(seed);
  const preparedSeed = { ...seed, plan: prepared.plan };
  const images = yield* validateSeedCopies(preparedSeed).pipe(
    Effect.provideService(RuntimeProvider, provider),
  );
  yield* begin;
  yield* claimAppDataIdentity(target);
  yield* withSeedVolumePreparation(
    yield* seedCopyBarrier(preparedSeed, images),
    applyActivation({ ...prepared, provider, reconcile: false, complete: true }),
  );
});
