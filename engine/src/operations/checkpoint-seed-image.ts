import { imageLookup } from "@lando/container-runtime/image-ensure";
import { sameImageId } from "@lando/container-runtime/image-pull";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type ServiceDataVersion,
  type ServiceName,
  type ServicePlan,
  type VolumeIdentity,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import type { ApplyResult, RuntimeProviderShape, StateStoreShape } from "@lando/sdk/services";
import {
  type CheckpointImage,
  readVolumeInitialization,
  volumeInitialization,
} from "@lando/state-store/volume-initialization";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import { Effect } from "effect";
import { activeLocatedVolumes } from "../lifecycle/volume-coordination.ts";
import { sameVolumeLocation } from "../lifecycle/volume-location.ts";
import { dispatchesArtifactBuild } from "../services/build-artifact-runner.ts";
import { seedRefused } from "./checkpoint-seed-selection.ts";
import { catalogDatabaseDataMount } from "./database-convergence/target.ts";

type SeededVolumeImage = {
  readonly identity: VolumeIdentity;
  readonly image: CheckpointImage;
};

const checkpointImageUnavailable = (service: ServicePlan, reason: string) =>
  new ProviderUnavailableError({
    providerId: service.provider,
    operation: "activate-checkpoint-seed",
    message: `Cannot open checkpoint data for ${service.name}: ${reason}`,
    remediation:
      "Make the exact database image used by the checkpoint available to this service, then retry. Do not discard the seeded data unless you intend to replace it.",
  });

/** Read only receipts for mounted private volumes, under the caller's physical-volume coordination. */
const pendingImages = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  stateStore: StateStoreShape,
  discarded: ReadonlySet<string> = new Set(),
) {
  const byStore = new Map<string, SeededVolumeImage>();
  const mounted = new Map<string, ServicePlan>();
  for (const service of Object.values(plan.services))
    for (const mount of service.mounts)
      if (mount.type === "volume" && !mount.readOnly && !discarded.has(mount.store))
        mounted.set(mount.store, service);
  if (mounted.size === 0) return byStore;
  const app = planDataId(plan);
  const owner = planAppIdentity(plan).appRoot;
  for (const { ref, locator } of yield* activeLocatedVolumes) {
    const service = mounted.get(ref.store);
    if (service === undefined || ref.app !== app || ref.scope === "global" || locator.presence === "absent")
      continue;
    const record = yield* readVolumeInitialization(stateStore, locator.coordinationKey);
    if (
      record === null ||
      record.state._tag === "fresh" ||
      record.state.checkpointImage === undefined ||
      record.identity.ownerRoot !== owner ||
      !sameVolumeLocation(record.identity, locator)
    )
      continue;
    const identity = locator.identity;
    if (identity === undefined)
      return yield* checkpointImageUnavailable(service, `the generation of ${ref.store} is unverified.`);
    if (identity.generation !== record.identity.generation) continue;
    if (identity.ownerRoot !== owner || identity.origin !== record.identity.origin)
      return yield* checkpointImageUnavailable(service, `ownership of ${ref.store} is unverified.`);
    if (record.state._tag !== "seeded")
      return yield* checkpointImageUnavailable(service, `checkpoint seeding of ${ref.store} did not finish.`);
    byStore.set(ref.store, { identity: record.identity, image: record.state.checkpointImage });
  }
  return byStore;
});

const serviceImages = <T>(service: ServicePlan, pending: ReadonlyMap<string, T>) =>
  service.mounts.flatMap((mount) => {
    if (mount.type !== "volume" || mount.readOnly) return [];
    const guarded = pending.get(mount.store);
    return guarded === undefined ? [] : [guarded];
  });

const matchingImageId = Effect.fnUntraced(function* (
  service: ServicePlan,
  provider: Pick<RuntimeProviderShape, "findArtifact">,
  images: readonly CheckpointImage[],
) {
  if (service.artifact?.kind !== "ref") return undefined;
  const actual = (yield* provider.findArtifact(imageLookup(service, service.artifact.ref)))?.imageId;
  if (actual === undefined || images.some((image) => !sameImageId(image.imageId, actual))) return undefined;
  return actual;
});

/** SQL checks the database itself. A generated companion can inherit its mounts but build another image. */
export const requireCheckpointSeedWriters = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  provider: Pick<RuntimeProviderShape, "findArtifact">,
  images: ReadonlyMap<string, CheckpointImage>,
) {
  if (images.size === 0) return;
  for (const service of Object.values(plan.services)) {
    const shared = serviceImages(service, images).filter((image) => image.service !== service.name);
    if (shared.length === 0) continue;
    if ((yield* matchingImageId(service, provider, shared)) === undefined)
      return yield* seedRefused(
        plan.root,
        "seed-writer-image",
        `Cannot seed the worktree: ${service.name} can write database files but its image does not match the checkpoint or could not be verified.`,
        "Use the exact checkpoint image for every writable companion or remove its access to the database volume before seeding.",
      );
  }
});

/** A known different final image fails before app hooks. No probe means the final ID check decides. */
export const requireAcquiredCheckpointImages = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlanBase;
  readonly contracts: ReadonlyMap<ServiceName, ServiceDataVersion>;
  readonly stateStore: StateStoreShape;
  readonly discarded: ReadonlySet<string>;
}) {
  if (input.contracts.size === 0) return;
  const pending = yield* pendingImages(input.plan, input.stateStore, input.discarded);
  for (const service of Object.values(input.plan.services)) {
    const series = input.contracts.get(service.name)?.series;
    if (series === undefined || dispatchesArtifactBuild(service)) continue;
    const actual = series.imageId;
    if (
      actual !== undefined &&
      serviceImages(service, pending).some(({ image }) => !sameImageId(image.imageId, actual))
    )
      return yield* checkpointImageUnavailable(
        service,
        "the selected image differs from the checkpoint image.",
      );
  }
});

/** The final built/acquired reference is checked, then execution uses an immutable native ID. */
export const prepareCheckpointSeedImages = Effect.fnUntraced(function* <P extends AppPlanBase>(
  plan: P,
  provider: Pick<RuntimeProviderShape, "findArtifact">,
  stateStore: StateStoreShape,
) {
  const pending = yield* pendingImages(plan, stateStore);
  const pinned = new Map<ServiceName, ServicePlan>();
  for (const service of Object.values(plan.services)) {
    const volumes = serviceImages(service, pending);
    if (volumes.length === 0) continue;
    const actual = yield* matchingImageId(
      service,
      provider,
      volumes.map(({ image }) => image),
    );
    if (actual === undefined)
      return yield* checkpointImageUnavailable(
        service,
        "the selected image differs or could not be verified.",
      );
    const ref = actual.startsWith("sha256:") ? actual : `sha256:${actual}`;
    pinned.set(service.name, { ...service, artifact: { kind: "ref", ref }, pullPolicy: "never" });
  }
  return {
    plan:
      pinned.size === 0
        ? plan
        : {
            ...plan,
            services: Object.fromEntries(
              Object.entries(plan.services).map(([name, service]) => [
                name,
                pinned.get(service.name) ?? service,
              ]),
            ),
          },
    applied: Effect.fnUntraced(function* (result: ApplyResult) {
      for (const service of pinned.values()) {
        if (
          service.parked === true ||
          (result.services !== undefined && result.services[service.name] === undefined)
        )
          continue;
        // A later plan can reuse the name and volume for a non-database process.
        const mount = catalogDatabaseDataMount(service);
        if (mount === undefined || mount.readOnly || mount.subpath) continue;
        const guarded = pending.get(mount.store);
        if (guarded?.image.service !== service.name) continue;
        const { identity, image } = guarded;
        const hold = yield* requireExclusiveVolumeLock(identity.coordinationKey, "settle-checkpoint-image");
        const receipt = yield* volumeInitialization(stateStore, identity);
        if (!(yield* receipt.settleCheckpointImage(hold, image)))
          return yield* checkpointImageUnavailable(
            service,
            `the receipt for ${identity.nativeName} changed.`,
          );
      }
    }),
  };
});
