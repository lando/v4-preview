import { join } from "node:path";
import { APP_LABEL, SCRATCH_LABEL, VOLUME_OWNER_LABEL } from "@lando/container-runtime/labels";
import { makeLandoPaths } from "@lando/paths";
import { type AppPlanBase, LANDO_DATA_ROOT_LABEL, ProviderId } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import {
  type HostInventory,
  deduplicateObservedServices,
  serviceEffectiveProviderId,
  volumeEffectiveProviderId,
} from "./host-inventory.ts";
import { labelsProveOwner } from "./owned-containers.ts";

const APPLIED_PLANS_NAMESPACE = "applied-plans";
const GLOBAL_APP_ID = "global";

export interface AppsListEntry {
  readonly appId: string;
  readonly appName: string;
  readonly providerId: string;
  readonly appRoot: string;
  readonly services: readonly string[];
  readonly scratch?: boolean;
}

export interface OwnedAppResource {
  readonly providerId?: string;
  readonly appId: string;
  readonly appRoot?: string;
}

export const appliedPlansDirectory = (userDataRoot: string, pluginId = "@lando/provider-lando"): string =>
  join(makeLandoPaths({ userDataRoot }).pluginStateDir(pluginId), APPLIED_PLANS_NAMESPACE);

const uniqueSorted = (values: ReadonlyArray<string>): string[] =>
  [...new Set(values)].sort((left, right) => left.localeCompare(right));

const entryKind = (entry: Pick<AppsListEntry, "appId" | "scratch">): "global" | "scratch" | "user" =>
  entry.appId === GLOBAL_APP_ID ? "global" : entry.scratch === true ? "scratch" : "user";

export const appsListIdentity = (
  entry: Pick<AppsListEntry, "providerId" | "appRoot" | "appId" | "scratch">,
): string => `${entry.providerId}\0${entry.appRoot}\0${entryKind(entry)}\0${entry.appId}`;

const preferProviderId = (left: string, right: string): string => {
  if (left === "cache" && right !== "cache") return right;
  return left;
};

const preferName = (left: string, right: string, appId: string): string => {
  if (left === appId && right !== appId) return right;
  return left;
};

const preferRoot = (left: string, right: string): string => {
  if (left === "" && right !== "") return right;
  return left;
};

const mergeEntries = (existing: AppsListEntry, entry: AppsListEntry): AppsListEntry => ({
  appId: existing.appId,
  appName: preferName(existing.appName, entry.appName, entry.appId),
  providerId: preferProviderId(existing.providerId, entry.providerId),
  appRoot: preferRoot(existing.appRoot, entry.appRoot),
  services: uniqueSorted([...existing.services, ...entry.services]),
  ...(existing.scratch === true || entry.scratch === true ? { scratch: true } : {}),
});

export const mergeAppsListEntries = (entries: ReadonlyArray<AppsListEntry>): AppsListEntry[] => {
  const byIdentity = new Map<string, AppsListEntry>();
  for (const entry of entries) {
    const key = appsListIdentity(entry);
    const existing = byIdentity.get(key);
    byIdentity.set(key, existing === undefined ? entry : mergeEntries(existing, entry));
  }
  const cacheRows = [...byIdentity.entries()].filter(([, entry]) => entry.providerId === "cache");
  for (const [key, entry] of cacheRows) {
    const owner = [...byIdentity.entries()].find(
      ([, other]) =>
        other.providerId !== "cache" &&
        other.appId === entry.appId &&
        other.appRoot === entry.appRoot &&
        entryKind(other) === entryKind(entry),
    );
    if (owner === undefined) continue;
    byIdentity.set(owner[0], mergeEntries(owner[1], entry));
    byIdentity.delete(key);
  }
  return [...byIdentity.values()];
};

const isScratchPlan = (plan: AppPlanBase): boolean => "@lando/core/scratch" in plan.extensions;

export const persistedEntriesFromPlans = (plans: ReadonlyArray<AppPlanBase>): AppsListEntry[] =>
  plans.map((plan) => ({
    appId: String(plan.id),
    appName: plan.name,
    providerId: String(plan.provider),
    appRoot: plan.identity?.appRoot ?? plan.root,
    services: uniqueSorted(Object.keys(plan.services)),
    ...(isScratchPlan(plan) ? { scratch: true } : {}),
  }));

const isProvenAppContainer = (container: ServiceRuntimeInfo, providerId: string): boolean =>
  container.appRoot !== undefined &&
  labelsProveOwner(
    {
      id: container.app,
      root: container.appRoot,
      provider: ProviderId.make(providerId),
      identity: { dataRoot: container.labels?.[LANDO_DATA_ROOT_LABEL] },
    },
    container,
  );

export const projectInventoryEntries = (
  inventory: Pick<HostInventory, "snapshots" | "appliedPlans">,
): {
  readonly persisted: AppsListEntry[];
  readonly running: AppsListEntry[];
  /** Apps with containers, none of them running. */
  readonly stopped: AppsListEntry[];
  readonly ownedResources: OwnedAppResource[];
} => {
  const persisted = persistedEntriesFromPlans(inventory.appliedPlans);
  const dedupedServices = deduplicateObservedServices(inventory.snapshots, inventory.appliedPlans);

  const observedGroups = new Map<
    string,
    {
      appId: string;
      appRoot: string;
      providerId: string;
      scratch: boolean;
      active: boolean;
      services: Set<string>;
    }
  >();
  const ownedMap = new Map<string, OwnedAppResource>();

  const addOwned = (providerId: string, appId: string, appRoot?: string): void => {
    const normalizedRoot = appRoot === undefined || appRoot === "" ? undefined : appRoot;
    const key = `${providerId}\0${appId}\0${normalizedRoot ?? ""}`;
    if (!ownedMap.has(key)) {
      ownedMap.set(key, {
        providerId,
        appId,
        ...(normalizedRoot === undefined ? {} : { appRoot: normalizedRoot }),
      });
    }
  };

  for (const service of dedupedServices) {
    const appId = String(service.app);
    if (appId.length === 0) continue;
    const providerId = String(serviceEffectiveProviderId(service, inventory.appliedPlans));
    const appRoot = service.appRoot ?? "";
    if (service.status !== "absent") addOwned(providerId, appId, appRoot);
    const active = service.status === "running";
    // A stopped container joins the list only when its labels agree on the app it belongs to.
    if (!active && !isProvenAppContainer(service, providerId)) continue;
    const scratch = service.labels?.[SCRATCH_LABEL] === "TRUE";
    const key = appsListIdentity({ providerId, appRoot, appId, ...(scratch ? { scratch: true } : {}) });
    const existing = observedGroups.get(key) ?? {
      appId,
      appRoot,
      providerId,
      scratch,
      active,
      services: new Set<string>(),
    };
    const serviceName = String(service.service);
    if (serviceName.length > 0) existing.services.add(serviceName);
    observedGroups.set(key, { ...existing, active: existing.active || active });
  }

  for (const snapshot of inventory.snapshots) {
    for (const volume of snapshot.volumes) {
      const labelApp = volume.labels?.[APP_LABEL];
      const appId = String(volume.ref.app || labelApp || "");
      if (appId.length === 0) continue;
      const providerId = String(volumeEffectiveProviderId(volume, snapshot.providerId));
      const appRoot = volume.identity?.ownerRoot ?? volume.labels?.[VOLUME_OWNER_LABEL];
      addOwned(providerId, appId, appRoot);
    }
  }

  const entriesWhere = (active: boolean): AppsListEntry[] =>
    [...observedGroups.values()]
      .filter((info) => info.active === active)
      .map((info) => ({
        appId: info.appId,
        appName: info.appId,
        providerId: info.providerId,
        appRoot: info.appRoot,
        services: uniqueSorted([...info.services]),
        ...(info.scratch ? { scratch: true } : {}),
      }));

  return {
    persisted,
    running: entriesWhere(true),
    stopped: entriesWhere(false),
    ownedResources: [...ownedMap.values()],
  };
};
