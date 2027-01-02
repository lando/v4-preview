import { mapFailures } from "@lando/sdk/command-result";
import { type AppliedStateVersionError, ProviderUnavailableError } from "@lando/sdk/errors";
import { type AbsolutePath, type AppId, LANDO_DATA_ROOT_LABEL, planAppIdentity } from "@lando/sdk/schema";
import { type OwnedResourcesCleanupOptions, StateStore, VolumeReceipts } from "@lando/sdk/services";
import { withPhysicalVolumeLocks } from "@lando/state-store/volume-lock";
import { Effect, Option } from "effect";
import { type AdoptionReceipt, dataRootRefusal, decideDataRootOwnership } from "./data-root-ownership.ts";
import { VOLUME_INSTANCE_LABEL } from "./labels.ts";
import { volumeCoordinationKey } from "./native-volume-identity.ts";
import type { makeResourceOwnershipStore } from "./resource-ownership.ts";
import { ownershipFailure } from "./resource-ownership-inventory.ts";
import {
  type SkippedVolume,
  type TeardownVolumeRuntime,
  type VolumeDeletion,
  type VolumeDeletionCandidate,
  matchesSharedCache,
  protectedSkip,
  skippedCacheRemoval,
  skippedSharedCache,
  skippedVolume,
  snapshotVolumeDeletion,
} from "./teardown-volumes.ts";
import { STORAGE_SCOPE_LABEL, volumeClassFromLabels } from "./volume-classes.ts";
import { GLOBAL_CACHE_OWNER, ownedVolumeLockTier, volumeOwnershipLabels } from "./volume-ownership.ts";
import { teardownVolumeFailure } from "./volume-removal.ts";
import { isVolumeCleanupPending, teardownRemovalEngine } from "./volume-removal-engine.ts";

type Inventory = NonNullable<
  Effect.Success<ReturnType<ReturnType<typeof makeResourceOwnershipStore>["loadOwned"]>>
>;

/**
 * Settle an inventory absence only after a fresh observation under the physical lock.
 * A shared cache needs an exact generation from the bound journal, never an app's hint.
 */
const settleAbsentInventoryVolume = Effect.fnUntraced(
  function* (runtime: TeardownVolumeRuntime, deletion: VolumeDeletion) {
    const { name: nativeName, ownerRoot, shared, tier } = deletion;
    const state = yield* Effect.serviceOption(StateStore);
    const receipts = yield* Effect.serviceOption(VolumeReceipts);
    if (Option.isNone(receipts) && runtime.endpointNamespace === undefined) return "absent" as const;
    if (Option.isNone(state)) return "unverified" as const;
    const key = yield* volumeCoordinationKey(
      { ...runtime, api: runtime, providerId: runtime.ctx.providerId },
      nativeName,
    );
    if (key === undefined) return "unverified" as const;
    const volume = { coordinationKey: key, nativeName, ownerRoot };
    return yield* withPhysicalVolumeLocks(
      state.value,
      [{ key, name: nativeName, mode: "exclusive", ...(tier === undefined ? {} : { tier }) }],
      Effect.gen(function* () {
        const engine = yield* teardownRemovalEngine(runtime, volume);
        if (Option.isNone(receipts) || (shared && !engine.bound)) return "absent" as const;
        const response = yield* engine.runtime
          .request({ method: "GET", path: `/volumes/${encodeURIComponent(nativeName)}` })
          .pipe(mapFailures((cause) => engine.refusal?.(cause) ?? cause));
        if (response.status === 200) return skippedVolume(deletion, "volume changed after enumeration");
        if (response.status !== 404) {
          if (engine.refusal) return yield* engine.refusal();
          return "unverified" as const;
        }
        const settle = !shared
          ? receipts.value.settleAbsent(volume)
          : engine.bound?.generation && engine.bound.ownerRoot === ownerRoot
            ? receipts.value.settleGone({ ...volume, generation: engine.bound.generation, origin: "created" })
            : undefined;
        if (settle === undefined)
          return skippedVolume(deletion, "the recovery record lacks the shared cache's owner or generation");
        yield* engine.settle("absent", settle);
        return "absent" as const;
      }),
    );
  },
  (effect, _runtime, volume) =>
    effect.pipe(
      Effect.catchTag("StateStoreError", () => Effect.succeed("unverified" as const)),
      Effect.catchIf(
        (error) => error._tag !== "VolumeOperationError" || error.operation !== "removeVolume",
        () => Effect.succeed("unverified" as const),
      ),
      Effect.catchIf(
        (error) => volume.shared && !isVolumeCleanupPending(error),
        (error) => Effect.succeed(skippedCacheRemoval(volume, error)),
      ),
    ),
);

/**
 * Choose the inventory volumes an ownership cleanup deletes. Each candidate is proven against
 * the daemon before it joins the set; a shared cache that cannot be proven is kept and reported,
 * while an unproven app volume fails the cleanup.
 */
export const planInventoryVolumeDeletions = Effect.fnUntraced(function* (input: {
  readonly root: AbsolutePath;
  readonly resources: Inventory["resources"];
  readonly options: OwnedResourcesCleanupOptions;
  readonly coverage: { readonly provider: string; readonly app: AppId } | undefined;
  readonly runtime: TeardownVolumeRuntime;
  readonly store: ReturnType<typeof makeResourceOwnershipStore>;
  readonly skipped: SkippedVolume[];
  readonly userDataRoot?: string | undefined;
  readonly receipts: readonly AdoptionReceipt[];
  readonly checkAppliedState?: (
    appId: AppId,
  ) => Effect.Effect<void, ProviderUnavailableError | AppliedStateVersionError>;
}) {
  const { root, resources, options, coverage, skipped } = input;
  const volumeRuntime = input.runtime;
  const candidates: VolumeDeletionCandidate[] = [];
  const volumeRecords = [];
  let refusal: ProviderUnavailableError | undefined;
  for (const resource of resources) {
    if (resource.kind !== "volume") continue;
    const dataRoot = input.userDataRoot ?? resource.dataRoot;
    if (options.appIds !== undefined && !options.appIds.includes(resource.appId)) continue;
    const shared = resource.volumeScope === "global" && resource.volumeClass === "cache";
    if (shared && options.releaseCaches === true && options.purgeCaches !== true) {
      yield* input.store.retire(root, resource);
      continue;
    }
    const retainedGlobal =
      resource.volumeScope === "global" &&
      resource.volumeClass === "data" &&
      input.receipts.some(
        (receipt) =>
          receipt.kind === "volume" &&
          receipt.nativeName === resource.nativeName &&
          receipt.appId === resource.appId &&
          receipt.dataRoot === dataRoot,
      );
    const covered =
      !retainedGlobal &&
      coverage?.provider === resource.providerId &&
      (shared || coverage.app === resource.appId);
    if (
      !(resource.volumeClass === "cache"
        ? options.purgeCaches
        : (resource.volumeScope !== "global" || retainedGlobal) && options.volumes)
    )
      continue;
    const store = { name: resource.nativeName, scope: resource.volumeScope, kind: resource.volumeClass };
    const expected = volumeOwnershipLabels(
      {
        id: resource.appId,
        provider: resource.providerId,
        root,
        identity: {
          ...planAppIdentity({ root }),
          ...(resource.dataRoot === undefined ? {} : { dataRoot: resource.dataRoot }),
        },
      },
      store,
    );
    const volume = {
      appId: resource.appId,
      name: resource.nativeName,
      volumeClass: resource.volumeClass,
      shared,
      ownerRoot: shared ? GLOBAL_CACHE_OWNER : root,
      tier: ownedVolumeLockTier(resource.appId, shared),
      matches: (labels: Readonly<Record<string, string>>) =>
        shared
          ? matchesSharedCache(resource.providerId, resource.nativeName, labels)
          : labels["dev.lando.app"] === resource.appId &&
            labels[STORAGE_SCOPE_LABEL] === resource.volumeScope &&
            volumeClassFromLabels(labels) === resource.volumeClass &&
            (dataRoot === undefined
              ? labels[LANDO_DATA_ROOT_LABEL] === undefined
              : decideDataRootOwnership(
                  {
                    kind: "volume",
                    nativeName: resource.nativeName,
                    labels,
                    volumeInstance: labels[VOLUME_INSTANCE_LABEL],
                  },
                  { dataRoot, receipts: input.receipts },
                ) === "owned") &&
            Object.entries(expected).every(
              ([key, value]) => key === LANDO_DATA_ROOT_LABEL || labels[key] === value,
            ),
    };
    const readable = yield* (input.checkAppliedState?.(resource.appId) ?? Effect.void).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => shared || error.operation === "applied-state.read",
        (error) =>
          Effect.sync(() => {
            skipped.push({ ...skippedVolume(volume, error.message), ...protectedSkip(error) });
            return false;
          }),
      ),
    );
    if (!readable) continue;
    const observed = yield* snapshotVolumeDeletion(volumeRuntime, volume).pipe(
      Effect.catchIf(
        () => shared,
        () =>
          Effect.succeed({
            kind: "unverified",
            labels: {} satisfies Readonly<Record<string, string>>,
          } as const),
      ),
    );
    switch (observed.kind) {
      case "skipped":
        skipped.push(observed.skip);
        break;
      case "reserved":
        break;
      case "absent": {
        const settlement = yield* settleAbsentInventoryVolume(volumeRuntime, volume);
        if (settlement === "absent") {
          const retire = input.store.retire(root, resource);
          yield* shared ? retire.pipe(Effect.catch(() => Effect.void)) : retire;
          break;
        }
        if (settlement === "unverified" && !shared)
          return yield* teardownVolumeFailure(
            volumeRuntime.ctx,
            `Could not confirm that volume ${resource.nativeName} is still absent.`,
          );
        skipped.push(settlement === "unverified" ? skippedCacheRemoval(volume) : settlement);
        break;
      }
      case "candidate":
        if (covered) break;
        if (!candidates.some((candidate) => candidate.key === observed.candidate.key))
          candidates.push(observed.candidate);
        volumeRecords.push(resource);
        break;
      case "unverified":
        if (covered) break;
        if (shared) skipped.push(skippedSharedCache(volume, resource.providerId, observed.labels));
        else {
          const labels: Readonly<Record<string, string>> = observed.labels;
          if (labels[LANDO_DATA_ROOT_LABEL] !== undefined && labels[LANDO_DATA_ROOT_LABEL] !== dataRoot)
            refusal = new ProviderUnavailableError({
              providerId: resource.providerId,
              operation: "resource-ownership",
              ...dataRootRefusal({ kind: "volume", nativeName: resource.nativeName, labels }),
            });
          else refusal ??= ownershipFailure(resource.providerId);
        }
        break;
    }
  }
  return { candidates, volumeRecords, refusal };
});
