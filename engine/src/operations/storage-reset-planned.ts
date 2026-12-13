import {
  type AppPlanBase,
  type DataStorePlan,
  type PortablePath,
  type ServiceName,
  type ServicePlan,
  type VolumeMountPlan,
  clonedServiceParent,
} from "@lando/sdk/schema";
import { isDependencyEnvironmentStore } from "../planner/dependency-environments.ts";
import { catalogDatabaseDataMount } from "./database-convergence/target.ts";
import { rebuildPlanForServices } from "./service-selection.ts";

export type StorageRole = "data" | "dependency-environment" | "shadow" | "home" | "cache";

export type { StorageResetScope } from "@lando/sdk/schema";

export interface SelectedStore {
  readonly store: DataStorePlan;
  readonly role: StorageRole;
  /**
   * Every desired service that mounts the store, generated companions included. The mount that
   * decided the selection comes first, so a caller can name the service and path it addressed.
   */
  readonly mounts: readonly [
    { readonly service: ServiceName; readonly target: PortablePath },
    ...{ readonly service: ServiceName; readonly target: PortablePath }[],
  ];
  /** Services to name in the `db:export` hints for this store. */
  readonly databases: ReadonlyArray<ServiceName>;
  readonly databaseFamily?: string;
}

export type KeptStore = SelectedStore &
  (
    | {
        readonly disposition: "protected";
        readonly reason: "home" | "cache" | "global" | "shared" | "subpath";
      }
    | { readonly disposition: "not-targeted" }
  );

export interface StorageResetSelection {
  readonly reset: ReadonlyArray<SelectedStore>;
  /** Stores of the named services that survive this reset. */
  readonly kept: ReadonlyArray<KeptStore>;
  /** Desired services that mount a reset store, generated companions included. */
  readonly holders: ReadonlyArray<ServiceName>;
  /** Holder services not explicitly named. */
  readonly recreated: ReadonlyArray<ServiceName>;
  /** Ordinary apply may replace drifted containers anywhere in this scope. Removing a container
   * can discard its anonymous volumes; the named stores in `reset` are the only explicit deletes. */
  readonly startScope: {
    readonly services: ReadonlyArray<ServiceName>;
    readonly mayReplaceDriftedContainers: true;
    readonly mayDiscardAnonymousVolumes: true;
  };
}

export type PlannedStorageReset<P extends AppPlanBase = AppPlanBase> = StorageResetSelection & {
  readonly relaunchPlan: P;
};

export type MountedVolume = {
  readonly service: ServicePlan;
  readonly mount: VolumeMountPlan;
};
export type ProtectedReason = Extract<KeptStore, { readonly disposition: "protected" }>["reason"];

/** The desired services that mount `storeName`, in plan order. */
export const mountedVolumes = (plan: AppPlanBase, storeName: string): ReadonlyArray<MountedVolume> =>
  Object.values(plan.services).flatMap((service) =>
    service.mounts.flatMap((mount) =>
      mount.type === "volume" && mount.store === storeName ? [{ service, mount }] : [],
    ),
  );

/** Every mount of the named services, in plan order. */
export const namedMounts = (plan: AppPlanBase, named: ReadonlySet<string>) =>
  Object.values(plan.services)
    .filter((service) => named.has(String(service.name)))
    .flatMap((service) => service.mounts.map((mount) => ({ service, mount })));

/** A generated companion counts as the service it was cloned from, never as another consumer. */
export const storeOwners = (plan: AppPlanBase, storeName: string): ReadonlySet<string> =>
  new Set(mountedVolumes(plan, storeName).map(({ service }) => clonedServiceParent(service) ?? service.name));

export const persistedHomeStore = (service: ServicePlan): string | undefined =>
  service.home?.state === "persisted" ? service.home.store : undefined;

export const roleOf = (
  plan: AppPlanBase,
  service: ServicePlan,
  mount: VolumeMountPlan,
  store: DataStorePlan,
): StorageRole => {
  if (store.kind === "cache") return "cache";
  if (persistedHomeStore(service) === store.name) return "home";
  if (isDependencyEnvironmentStore(plan, service, mount)) return "dependency-environment";
  return mount.origin === "derived" ? "shadow" : "data";
};

export const protectionOf = (
  service: ServicePlan,
  mount: VolumeMountPlan,
  store: DataStorePlan,
  named: ReadonlySet<string>,
  owners: ReadonlySet<string>,
): ProtectedReason | undefined => {
  if (store.kind === "cache") return "cache";
  if (store.scope === "global") return "global";
  if (mount.subpath !== undefined) return "subpath";
  if (persistedHomeStore(service) === store.name) return "home";
  if ([...owners].some((owner) => !named.has(owner))) return "shared";
  return undefined;
};

const mountsFor = (roleFrom: MountedVolume, all: ReadonlyArray<MountedVolume>): SelectedStore["mounts"] => {
  const first = { service: roleFrom.service.name, target: roleFrom.mount.target };
  const seen = new Set<string>([`${first.service}\0${first.target}`]);
  const rest: Array<{ readonly service: ServiceName; readonly target: PortablePath }> = [];
  for (const { service, mount } of all) {
    const key = `${service.name}\0${mount.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rest.push({ service: service.name, target: mount.target });
  }
  return [first, ...rest];
};

export const selectedStore = (input: {
  readonly plan: AppPlanBase;
  readonly store: DataStorePlan;
  readonly roleFrom: MountedVolume;
  readonly mounts: ReadonlyArray<MountedVolume>;
}): SelectedStore => {
  const databases = input.mounts
    .map(({ service }) => service)
    .filter((service) => catalogDatabaseDataMount(service)?.store === input.store.name);
  const databaseFamily = databases[0]?.connection?.family;
  return {
    store: input.store,
    role: roleOf(input.plan, input.roleFrom.service, input.roleFrom.mount, input.store),
    mounts: mountsFor(input.roleFrom, input.mounts),
    databases: [...new Set(databases.map(({ name }) => name))],
    ...(databaseFamily === undefined ? {} : { databaseFamily }),
  };
};

export const withHolders = <P extends AppPlanBase>(
  plan: P,
  named: ReadonlySet<ServiceName>,
  reset: ReadonlyArray<SelectedStore>,
  kept: ReadonlyArray<KeptStore>,
): PlannedStorageReset<P> => {
  const holders = new Set<ServiceName>();
  for (const entry of reset) {
    for (const { service } of mountedVolumes(plan, entry.store.name)) holders.add(service.name);
  }
  const relaunchPlan = rebuildPlanForServices(plan, [...named, ...holders]);
  return {
    reset,
    kept,
    holders: [...holders].sort(),
    recreated: [...holders].filter((name) => !named.has(name)).sort(),
    startScope: {
      services: Object.values(relaunchPlan.services).map(({ name }) => name),
      mayReplaceDriftedContainers: true,
      mayDiscardAnonymousVolumes: true,
    },
    relaunchPlan,
  };
};
