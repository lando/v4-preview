import { type AppPlanBase, LANDO_DATA_ROOT_LABEL, planAppIdentity, planDataId } from "@lando/sdk/schema";
import { Effect, Option, Schema } from "effect";
import { type AdoptionReceipt, dataRootRefusal } from "../data-root-ownership.ts";
import { STORE_LABEL } from "../labels.ts";
import { NativeVolumeSchema } from "../native-volume-identity.ts";
import { plannedStoreVolumeMatcher, plannedVolumeMatcher } from "../planned-volume-proof.ts";
import {
  type SkippedVolume,
  type TeardownVolumeRuntime,
  type VolumeDeletion,
  type VolumeDeletionCandidate,
  matchesSharedCache,
  skippedSharedCache,
  skippedVolume,
  snapshotVolumeDeletion,
} from "../teardown-volumes.ts";
import {
  STORAGE_SCOPE_LABEL,
  type TeardownVolumeSelection,
  teardownVolumeClasses,
  volumeClassForStore,
  volumeClassFromLabels,
} from "../volume-classes.ts";
import {
  GLOBAL_CACHE_OWNER,
  isGlobalCacheStore,
  ownedVolumeLockTier,
  planVolumeFilters,
} from "../volume-ownership.ts";
import { teardownVolumeFailure } from "../volume-removal.ts";

const NativeVolumes = Schema.Array(NativeVolumeSchema);
const VolumeList = Schema.fromJsonString(
  Schema.Union([NativeVolumes, Schema.Struct({ Volumes: Schema.NullOr(NativeVolumes) })]),
);

export const planVolumeDeletions = Effect.fnUntraced(function* (
  runtime: TeardownVolumeRuntime,
  plan: AppPlanBase,
  selection: TeardownVolumeSelection & { readonly adoptionReceipts?: readonly AdoptionReceipt[] },
) {
  if (!selection.volumes && !selection.purgeCaches) return { candidates: [], skipped: [] };
  const classes = teardownVolumeClasses(selection);
  const appId = planDataId(plan);
  const receipts = selection.adoptionReceipts ?? [];
  const matchesApp = plannedVolumeMatcher(
    plan,
    classes.map((volumeClass) => planVolumeFilters(plan, [volumeClass])),
    receipts,
  );
  const dataRoot = plan.identity?.dataRoot;
  const names = new Map<string, VolumeDeletion>();
  for (const store of plan.stores) {
    const volumeClass = volumeClassForStore(store);
    if (!classes.includes(volumeClass)) continue;
    const shared = isGlobalCacheStore(store);
    if (store.scope === "global" && !shared) continue;
    const matchesStore = shared ? undefined : plannedStoreVolumeMatcher(plan, store, receipts);
    names.set(store.name, {
      appId,
      name: store.name,
      volumeClass,
      shared,
      ownerRoot: shared ? GLOBAL_CACHE_OWNER : planAppIdentity(plan).appRoot,
      tier: ownedVolumeLockTier(plan.id, shared),
      matches: (labels) =>
        matchesStore === undefined
          ? matchesSharedCache(plan.provider, store.name, labels)
          : matchesStore(store.name, labels),
    });
  }
  const response = yield* runtime.request({ method: "GET", path: "/volumes" });
  const list = Schema.decodeUnknownOption(VolumeList)(response.body);
  if (response.status !== 200 || Option.isNone(list))
    return yield* teardownVolumeFailure(runtime.ctx, "Could not enumerate app-owned volumes.", response);
  const candidates: VolumeDeletionCandidate[] = [];
  const skipped: SkippedVolume[] = [];
  for (const { Name: name, Labels } of "Volumes" in list.value ? (list.value.Volumes ?? []) : list.value) {
    const labels = Labels ?? {};
    const named = names.get(name);
    if (named === undefined && !matchesApp(name, labels)) continue;
    const volumeClass = volumeClassFromLabels(labels);
    const volume = named ?? {
      appId,
      name,
      volumeClass,
      shared: false,
      ownerRoot: planAppIdentity(plan).appRoot,
      tier: ownedVolumeLockTier(plan.id, false),
      matches: (fresh: Readonly<Record<string, string>>) =>
        matchesApp(name, fresh) &&
        fresh[STORE_LABEL] === labels[STORE_LABEL] &&
        fresh[STORAGE_SCOPE_LABEL] === labels[STORAGE_SCOPE_LABEL] &&
        volumeClassFromLabels(fresh) === volumeClass,
    };
    const observed = yield* snapshotVolumeDeletion(runtime, volume, labels).pipe(
      Effect.catchIf(
        () => volume.shared,
        () => Effect.succeed({ kind: "unverified", labels } as const),
      ),
    );
    switch (observed.kind) {
      case "candidate":
        candidates.push(observed.candidate);
        break;
      case "skipped":
        skipped.push(observed.skip);
        break;
      case "unverified":
        if (volume.shared) skipped.push(skippedSharedCache(volume, plan.provider, observed.labels));
        else if (
          observed.labels[LANDO_DATA_ROOT_LABEL] !== undefined &&
          observed.labels[LANDO_DATA_ROOT_LABEL] !== dataRoot
        ) {
          const { message, remediation } = dataRootRefusal({
            kind: "volume",
            nativeName: name,
            labels: observed.labels,
          });
          skipped.push(skippedVolume(volume, `${message} ${remediation}`));
        }
        break;
      case "absent":
      case "reserved":
        break;
    }
  }
  return { candidates, skipped };
});
