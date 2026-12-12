/**
 * Location proves the owner root and generation, not that the volume belongs to the current
 * data root or store. An adoption receipt can cover a missing data-root label.
 */
import { type AppPlanBase, LANDO_DATA_ROOT_LABEL } from "@lando/sdk/schema";

import { type AdoptionReceipt, decideDataRootOwnership } from "./data-root-ownership.ts";
import { AGENT_SESSION_LABEL, STORE_LABEL, VOLUME_INSTANCE_LABEL } from "./labels.ts";
import { type VolumeFilterMap, volumeMatchesFilters } from "./podman/volume-prune.ts";
import {
  STORAGE_SCOPE_LABEL,
  isGlobalScopedVolume,
  volumeClassForStore,
  volumeClassFromLabels,
} from "./volume-classes.ts";
import { coherentVolumeOwnership, planVolumeFilters } from "./volume-ownership.ts";

const ownedByPlan =
  (plan: AppPlanBase, receipts: readonly AdoptionReceipt[]) =>
  (name: string, labels: Readonly<Record<string, string>>): boolean => {
    const dataRoot = plan.identity?.dataRoot;
    return (
      !isGlobalScopedVolume(labels) &&
      (dataRoot === undefined
        ? labels[LANDO_DATA_ROOT_LABEL] === undefined
        : decideDataRootOwnership(
            { kind: "volume", nativeName: name, labels, volumeInstance: labels[VOLUME_INSTANCE_LABEL] },
            { dataRoot, receipts },
          ) === "owned") &&
      coherentVolumeOwnership(labels, plan.provider)
    );
  };

/** Teardown also matches volumes whose stores are no longer in the plan. */
export const plannedVolumeMatcher = (
  plan: AppPlanBase,
  filters: readonly VolumeFilterMap[],
  receipts: readonly AdoptionReceipt[],
) => {
  const owned = ownedByPlan(plan, receipts);
  return (name: string, labels: Readonly<Record<string, string>>): boolean =>
    owned(name, labels) && filters.some((filter) => volumeMatchesFilters(labels, filter));
};

/** An owned data volume no longer declared in the reconciled plan, not an agent relay. */
export const unusedAppVolumeMatcher = (plan: AppPlanBase, receipts: readonly AdoptionReceipt[]) => {
  const ownedData = plannedVolumeMatcher(plan, [planVolumeFilters(plan, ["data"])], receipts);
  const stores = new Set<string>(plan.stores.map(({ name }) => name));
  return (name: string, labels: Readonly<Record<string, string>>): boolean =>
    labels[STORE_LABEL] === name &&
    !stores.has(name) &&
    !Object.hasOwn(labels, AGENT_SESSION_LABEL) &&
    ownedData(name, labels);
};

/** Derive the expected class from the store, never from the observed labels. */
export const plannedStoreVolumeMatcher = (
  plan: AppPlanBase,
  store: AppPlanBase["stores"][number],
  receipts: readonly AdoptionReceipt[],
) => {
  const volumeClass = volumeClassForStore(store);
  const matchesPlan = plannedVolumeMatcher(plan, [planVolumeFilters(plan, [volumeClass])], receipts);
  return (name: string, labels: Readonly<Record<string, string>>): boolean =>
    matchesPlan(name, labels) &&
    labels[STORE_LABEL] === store.name &&
    labels[STORAGE_SCOPE_LABEL] === store.scope &&
    volumeClassFromLabels(labels) === volumeClass;
};
