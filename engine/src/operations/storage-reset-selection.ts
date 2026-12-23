import type { ServiceStorageResetError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type DataStorePlan,
  type ServiceName,
  type ServicePlan,
  containerDestinationRefusalMessage,
  landoNativeAppSlug,
  landoServiceContainerName,
  mountTargetCovers,
  parseContainerDestination,
} from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { Result } from "effect";
import {
  type KeptStore,
  type MountedVolume,
  type PlannedStorageReset,
  type ProtectedReason,
  type SelectedStore,
  type StorageResetScope,
  mountedVolumes,
  namedMounts,
  protectionOf,
  selectedStore,
  storeOwners,
  withHolders,
} from "./storage-reset-planned.ts";
import { notMounted, notResettable, nothingToReset, selectionRequired } from "./storage-reset-refusals.ts";

// The pure selection behind a storage reset: which stores of the named services are deleted and
// recreated, which are kept and why, and which extra services mount a reset store. Selection is a
// function of the desired plan alone; live evidence may refuse it later but never change it.

export type { ServiceStorageResetError } from "@lando/sdk/errors";
export type {
  PlannedStorageReset,
  SelectedStore,
  StorageResetScope,
  StorageResetSelection,
} from "./storage-reset-planned.ts";

const PROTECTION_ORDER: ReadonlyArray<ProtectedReason> = ["cache", "global", "subpath", "home", "shared"];

/** Every store a named service mounts is either reset or kept for a protection reason. */
export const classifyServiceStorageReset = (plan: AppPlanBase, named: ReadonlySet<ServiceName>) => {
  const kept: Extract<KeptStore, { readonly disposition: "protected" }>[] = [];
  const reset: SelectedStore[] = [];
  for (const store of plan.stores) {
    const mounts = mountedVolumes(plan, store.name);
    const namedVolumes = mounts.filter(({ service }) => named.has(service.name));
    const first = namedVolumes[0];
    if (first === undefined) continue;
    const owners = storeOwners(plan, store.name);
    const protection = namedVolumes
      .flatMap((entry) => {
        const reason = protectionOf(entry.service, entry.mount, store, named, owners);
        return reason === undefined ? [] : [{ ...entry, reason }];
      })
      .toSorted(
        (left, right) => PROTECTION_ORDER.indexOf(left.reason) - PROTECTION_ORDER.indexOf(right.reason),
      )[0];
    const selected = selectedStore({ plan, store, roleFrom: protection ?? first, mounts });
    if (protection !== undefined) {
      kept.push({ ...selected, disposition: "protected", reason: protection.reason });
      continue;
    }
    reset.push(selected);
  }
  return { reset, kept };
};

const unresettableMount = (
  entry: { readonly service: ServicePlan; readonly mount: ServicePlan["mounts"][number] },
  stores: ReadonlyMap<string, DataStorePlan>,
): string | undefined => {
  const { mount } = entry;
  switch (mount.type) {
    case "bind":
      return "a bind mount of a host folder";
    case "tmpfs":
      return "a memory-backed tmpfs mount";
    case "inline":
      return "a read-only file Lando writes from the plan";
    case "volume":
      break;
    default:
      return mount satisfies never;
  }
  if (mount.subpath !== undefined) return "a subpath of a data store";
  const store = stores.get(mount.store);
  if (store === undefined) return "a mount of a store the plan does not declare";
  if (store.kind === "cache") return "a shared cache store";
  if (store.scope === "global") return "a `scope: global` store";
  return undefined;
};

const targetSelection = <P extends AppPlanBase>(input: {
  readonly plan: P;
  readonly named: ReadonlySet<ServiceName>;
  readonly services: ReadonlyArray<ServiceName>;
  readonly targets: readonly [string, ...string[]];
}): Result.Result<PlannedStorageReset<P>, ServiceStorageResetError> => {
  const { plan, named } = input;
  const mounts = namedMounts(plan, named);
  const volumeTargets = [
    ...new Set(mounts.flatMap(({ mount }) => (mount.type === "volume" ? [String(mount.target)] : []))),
  ];
  const stores = new Map<string, DataStorePlan>(
    plan.stores.map((store): [string, DataStorePlan] => [store.name, store]),
  );
  const chosen = new Map<string, MountedVolume>();
  for (const requested of input.targets) {
    const parsed = parseContainerDestination(requested);
    if (!parsed.ok) {
      return Result.fail(
        notResettable(plan, {
          target: requested,
          description: containerDestinationRefusalMessage(parsed.reason, requested),
        }),
      );
    }
    const target = String(parsed.value);
    const at = mounts.filter(({ mount }) => String(mount.target) === target);
    if (at.length === 0) {
      const covering = mounts
        .flatMap(({ service, mount }) =>
          mount.type === "volume" && mountTargetCovers(mount.target, target)
            ? [
                {
                  service: service.name,
                  target: String(mount.target),
                  depth: mount.target.split("/").length,
                },
              ]
            : [],
        )
        .sort((left, right) => right.depth - left.depth)[0];
      return Result.fail(
        notMounted(plan, {
          target,
          services: input.services,
          targets: volumeTargets,
          ...(covering === undefined
            ? {}
            : { covering: { service: covering.service, target: covering.target } }),
        }),
      );
    }
    for (const entry of at) {
      const description = unresettableMount(entry, stores);
      if (description !== undefined)
        return Result.fail(
          notResettable(plan, {
            target,
            description,
            service: String(entry.service.name),
            ...(entry.mount.type === "volume" ? { store: entry.mount.store } : {}),
          }),
        );
      if (entry.mount.type === "volume")
        chosen.set(entry.mount.store, { service: entry.service, mount: entry.mount });
    }
  }
  const reset = [...chosen].flatMap(([storeName, roleFrom]) => {
    const store = stores.get(storeName);
    return store === undefined
      ? []
      : [selectedStore({ plan, store, roleFrom, mounts: mountedVolumes(plan, storeName) })];
  });
  const kept: KeptStore[] = [];
  for (const store of plan.stores) {
    if (chosen.has(store.name)) continue;
    const mounts = mountedVolumes(plan, store.name);
    const roleFrom = mounts.find(({ service }) => named.has(service.name));
    if (roleFrom === undefined) continue;
    kept.push({
      ...selectedStore({ plan, store, roleFrom, mounts }),
      disposition: "not-targeted",
    });
  }
  return Result.succeed(withHolders(plan, named, reset, kept));
};

/**
 * Selects the stores a storage reset deletes. Pure: the same reconciled plan always yields the
 * same selection, which is what lets a reviewer's approval be compared under the app lock. The
 * caller validates that every named service exists before asking.
 */
export const selectStorageReset = <P extends AppPlanBase>(
  plan: P,
  request: { readonly services: ReadonlyArray<ServiceName>; readonly scope: StorageResetScope },
): Result.Result<PlannedStorageReset<P>, ServiceStorageResetError> => {
  if (request.services.length === 0) return Result.fail(selectionRequired(plan));
  const named = new Set(request.services);
  switch (request.scope.kind) {
    case "service": {
      const { reset, kept } = classifyServiceStorageReset(plan, named);
      return reset.length === 0
        ? Result.fail(nothingToReset(plan, request.services, kept))
        : Result.succeed(withHolders(plan, named, reset, kept));
    }
    case "targets":
      return targetSelection({
        plan,
        named,
        services: request.services,
        targets: request.scope.targets,
      });
    default:
      return request.scope satisfies never;
  }
};

/**
 * Whether one live container of a holder service holds, or may hold, any reset store. Observed
 * mounts decide first and an incomplete table is never evidence of absence; without a table, a
 * recorded service's only row is judged by the applied plan, and only when that record describes
 * this realization. Anything else is unverified and refuses.
 */
export const rowMayHold = (
  row: ServiceRuntimeInfo,
  rows: ReadonlyArray<ServiceRuntimeInfo>,
  applied: AppPlanBase | undefined,
  stores: ReadonlySet<string>,
): "holds" | "clear" | "unverified" => {
  if (row.mounts?.status === "present") {
    let incomplete = false;
    for (const mount of row.mounts.mounts) {
      if (mount.type === "bind" || mount.type === "tmpfs") continue;
      if (mount.type === "volume") {
        // A volume mount without its native name cannot rule the store out.
        if (mount.source === undefined || mount.source === "") incomplete = true;
        else if (stores.has(mount.source)) return "holds";
        continue;
      }
      // An unknown mount kind may be a volume this store backs.
      incomplete = true;
    }
    return incomplete ? "unverified" : "clear";
  }
  const recorded = applied?.services[row.service];
  if (applied === undefined || recorded === undefined) return "unverified";
  if (rows.filter((candidate) => candidate.service === row.service).length !== 1) return "unverified";
  // A row under another name is a different realization, so the applied record does not describe it.
  // A scratch container created before scratch names moved to the `s--` namespace still
  // carries the old slug-derived name; the applied record describes that realization too.
  if (
    row.nativeName !== undefined &&
    row.nativeName !== landoServiceContainerName(landoNativeAppSlug(applied), String(row.service)) &&
    !(
      Object.hasOwn(applied.extensions, "@lando/core/scratch") &&
      row.nativeName === landoServiceContainerName(applied.slug, String(row.service))
    )
  )
    return "unverified";
  return recorded.mounts.some((mount) => mount.type === "volume" && stores.has(mount.store))
    ? "holds"
    : "clear";
};
