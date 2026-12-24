/**
 * Location proves the owner root and generation, not that the volume belongs to the current
 * data root or store. An adoption receipt can cover a missing data-root label.
 */
import {
  type AppPlanBase,
  type DataStorePlan,
  LANDO_DATA_ROOT_LABEL,
  type VolumeIdentity,
  type VolumeLocator,
  isScratchApp,
  planAppIdentity,
} from "@lando/sdk/schema";

import { type AdoptionReceipt, decideDataRootOwnership } from "./data-root-ownership.ts";
import { AGENT_SESSION_LABEL, STORE_LABEL, VOLUME_INSTANCE_LABEL, isScratchResource } from "./labels.ts";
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
      isScratchResource({ labels }) === isScratchApp(plan) &&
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

export type PlannedVolumeLocation = Pick<VolumeLocator, "coordinationKey" | "nativeName">;

const sameLocation = (left: PlannedVolumeLocation, right: PlannedVolumeLocation): boolean =>
  left.coordinationKey === right.coordinationKey && left.nativeName === right.nativeName;

/** What a fresh observation proves about one store's volume, without a command-specific refusal. */
export type PlannedVolumeProof =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      /** Carries the generation that may be acted on. */
      readonly identity: VolumeIdentity;
      readonly labels: Readonly<Record<string, string>>;
    }
  | { readonly kind: "unproven"; readonly detail: string };

/**
 * Pure proof that a freshly located volume belongs to the planned store and was created by Lando.
 * Adopted and legacy volumes are unproven here (`origin !== "created"`).
 */
export const provePlannedVolume = (input: {
  readonly plan: AppPlanBase;
  readonly store: DataStorePlan;
  readonly expected: PlannedVolumeLocation;
  readonly locator: VolumeLocator;
  readonly receipts?: readonly AdoptionReceipt[];
}): PlannedVolumeProof => {
  const { plan, store, expected, locator } = input;
  const receipts = input.receipts ?? [];
  if (!sameLocation(expected, locator))
    return { kind: "unproven", detail: "its native name or physical coordination key changed" };
  if (locator.presence === "absent") return { kind: "absent" };
  if (locator.presence !== "present") return { kind: "unproven", detail: "its presence was not established" };
  const identity = locator.identity;
  if (identity === undefined || identity.origin !== "created")
    return { kind: "unproven", detail: "it is not a volume this Lando created" };
  if (!sameLocation(locator, identity))
    return { kind: "unproven", detail: "its identity does not match its physical location" };
  if (identity.ownerRoot !== planAppIdentity(plan).appRoot)
    return { kind: "unproven", detail: "it belongs to another app's data root" };
  const labels = locator.labels ?? {};
  if (labels[VOLUME_INSTANCE_LABEL] !== identity.generation)
    return { kind: "unproven", detail: "its instance label does not match its generation" };
  if (!plannedStoreVolumeMatcher(plan, store, receipts)(locator.nativeName, labels))
    return {
      kind: "unproven",
      detail: "its labels do not prove this app, owner, and store for this provider",
    };
  return { kind: "present", identity, labels };
};
