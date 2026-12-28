import type { AppPlanBase, LabelMap } from "@lando/sdk/schema";

import type { VolumeSelectorClass } from "./podman/volume-prune.ts";

/** Written by `volumeCreationLabels` for cache stores only, so its absence means a data volume. */
export const STORAGE_KIND_LABEL = "dev.lando.storage-kind";

/** Written by `volumeCreationLabels` from `store.scope` for every Lando-created volume. */
export const STORAGE_SCOPE_LABEL = "dev.lando.scope";

/** The class a planned store belongs to; the write-side counterpart of {@link volumeClassFromLabels}. */
export const volumeClassForStore = (store: AppPlanBase["stores"][number]): VolumeSelectorClass =>
  store.kind === "cache" ? "cache" : "data";

/**
 * The class a volume was created under, read from the labels the creating provider wrote. Teardown
 * that has no plan left reads this where planful bring-down reads `store.kind`.
 */
export const volumeClassFromLabels = (labels: LabelMap | undefined): VolumeSelectorClass =>
  labels?.[STORAGE_KIND_LABEL] === "cache" ? "cache" : "data";

/** Global scope protects data volumes from app teardown; caches remain eligible for explicit purging. */
export const isGlobalScopedVolume = (labels: LabelMap | undefined): boolean =>
  labels?.[STORAGE_SCOPE_LABEL] === "global";

export interface TeardownVolumeSelection {
  readonly volumes?: boolean;
  readonly purgeCaches?: boolean;
}

/** The volume classes a teardown request covers; the one table both planful and orphan paths read. */
export const teardownVolumeClasses = (
  selection: TeardownVolumeSelection,
): ReadonlyArray<VolumeSelectorClass> => {
  if (selection.volumes === true && selection.purgeCaches === true) return ["cache", "data"];
  if (selection.purgeCaches === true) return ["cache"];
  return selection.volumes === true ? ["data"] : [];
};
