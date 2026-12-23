import { ROLE_LABEL, VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { adoptionReceiptsFromSummary, ownsServiceContainer } from "@lando/container-runtime/native-ownership";
import { plannedStoreVolumeMatcher } from "@lando/container-runtime/planned-volume-proof";
import type { NoProviderInstalledError, ServiceStorageResetError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type DataStorePlan,
  LANDO_DATA_ROOT_LABEL,
  type VolumeIdentity,
  type VolumeRef,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import {
  type ProviderError,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { coordinatedVolume } from "../lifecycle/volume-coordination.ts";
import {
  coordinationFailure,
  planAdoptionReceipts,
  sameVolumeLocation,
} from "../lifecycle/volume-location.ts";
import { ownedContainers } from "./owned-containers.ts";
import { unexpectedHolder, unprovenVolume } from "./storage-reset-refusals.ts";
import { type SelectedStore, type StorageResetSelection, rowMayHold } from "./storage-reset-selection.ts";

export interface ProvenVolume {
  readonly store: string;
  readonly ref: VolumeRef;
  /** `absent`: nothing to delete; `present`: this exact generation may be deleted. */
  readonly previous: { readonly kind: "absent" } | { readonly kind: "present"; readonly generation: string };
}

/** One entry per selected store, in selection order. */
export type StorageResetProof = ReadonlyArray<ProvenVolume>;

export interface StorageResetPreflight {
  readonly proof: StorageResetProof;
  readonly holderRows: ReadonlySet<ServiceRuntimeInfo>;
}

const proofRefusal = (plan: AppPlanBase, entry: SelectedStore, detail: string): ServiceStorageResetError => {
  const [first] = entry.mounts;
  return unprovenVolume(plan, {
    store: entry.store.name,
    service: String(first.service),
    target: String(first.target),
    detail,
  });
};

/** What a fresh observation proves about one store's volume, without a command-specific refusal. */
export type VolumeProof =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      /** Carries the generation that may be deleted. */
      readonly identity: VolumeIdentity;
      readonly labels: Readonly<Record<string, string>>;
    }
  | { readonly kind: "unproven"; readonly detail: string };

export const proveOwnedVolume = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlanBase;
  readonly store: DataStorePlan;
  readonly provider: Pick<RuntimeProviderShape, "id" | "locateVolume">;
}): Effect.fn.Return<VolumeProof, ProviderError> {
  const { plan, store } = input;
  const ref: VolumeRef = { app: planDataId(plan), store: store.name, scope: store.scope };
  const binding = yield* coordinatedVolume(plan, store.name);
  if (binding === undefined)
    return yield* coordinationFailure(
      input.provider.id,
      `Volume ${store.name} is not bound to the current volume coordination.`,
    );
  // Observe again under the coordination: admission may have proved this store before hooks and
  // builds ran, and the deletion must act on the generation that exists when it is decided.
  const locator = yield* input.provider.locateVolume(ref);
  if (!sameVolumeLocation(binding, locator))
    return { kind: "unproven", detail: "its native name or physical coordination key changed" };
  if (locator.presence === "absent") return { kind: "absent" };
  if (locator.presence !== "present") return { kind: "unproven", detail: "its presence was not established" };
  const identity = locator.identity;
  if (identity === undefined || identity.origin !== "created")
    return { kind: "unproven", detail: "it is not a volume this Lando created" };
  if (!sameVolumeLocation(locator, identity))
    return { kind: "unproven", detail: "its identity does not match its physical location" };
  if (identity.ownerRoot !== planAppIdentity(plan).appRoot)
    return { kind: "unproven", detail: "it belongs to another app's data root" };
  const labels = locator.labels ?? {};
  if (labels[VOLUME_INSTANCE_LABEL] !== identity.generation)
    return { kind: "unproven", detail: "its instance label does not match its generation" };
  const receipts = yield* planAdoptionReceipts(plan, store, locator, input.provider.id);
  if (!plannedStoreVolumeMatcher(plan, store, receipts)(locator.nativeName, labels))
    return {
      kind: "unproven",
      detail: "its labels do not prove this app, owner, and store for this provider",
    };
  return { kind: "present", identity, labels };
});

/**
 * Proves, under the coordination that holds every reset store's exclusive lock, that each may be
 * deleted by exact generation. The all-container inventory must succeed, and each actual holder
 * must be an owned container of a service the operation may explicitly remove.
 */
export const preflightStorageReset = Effect.fn("StorageReset.preflight")(function* (input: {
  readonly plan: AppPlanBase;
  readonly applied: AppPlanBase | undefined;
  readonly selection: StorageResetSelection;
  readonly provider: Pick<RuntimeProviderShape, "id" | "locateVolume" | "list" | "volumeHolders">;
  readonly admitted?: StorageResetProof;
}): Effect.fn.Return<
  StorageResetPreflight,
  ProviderError | NoProviderInstalledError | ServiceStorageResetError
> {
  const proof: Array<ProvenVolume> = [];
  for (const entry of input.selection.reset) {
    const { plan, provider } = input;
    const { store } = entry;
    const checked = yield* proveOwnedVolume({ plan, store, provider });
    if (checked.kind === "unproven") return yield* proofRefusal(plan, entry, checked.detail);
    const prior = input.admitted?.find((admitted) => admitted.store === store.name);
    if (
      checked.kind === "present" &&
      prior !== undefined &&
      (prior.previous.kind !== "present" || prior.previous.generation !== checked.identity.generation)
    )
      return yield* proofRefusal(plan, entry, "its generation changed after admission");
    proof.push({
      store: store.name,
      ref: { app: planDataId(plan), store: store.name, scope: store.scope },
      previous:
        checked.kind === "present" ? { kind: "present", generation: checked.identity.generation } : checked,
    });
  }
  const stores = input.selection.reset.map((entry) => entry.store.name);
  const observed = yield* input.provider.list({ app: input.plan.id, includeUnplanned: true });
  const candidates = ownedContainers(input.plan, observed);
  const serviceRows = candidates.filter((row) => !isHelperRow(row));
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  const readOwnership = Option.getOrUndefined(registry)?.resourceOwnership;
  const receipts =
    input.plan.identity?.dataRoot !== undefined &&
    serviceRows.some((row) => row.labels?.[LANDO_DATA_ROOT_LABEL] === undefined) &&
    readOwnership !== undefined
      ? adoptionReceiptsFromSummary(yield* readOwnership(input.plan.provider, input.plan.root))
      : [];
  const rows = serviceRows.filter((row) => ownsServiceContainer(input.plan, row, receipts));
  const ownedById = new Map(rows.map((row) => [row.containerId, row]));
  const helperIds = new Set(candidates.filter(isHelperRow).map((row) => row.containerId));
  const holderRows = new Set<ServiceRuntimeInfo>();
  const removable = new Set(input.selection.holders);
  const holders = { foreign: new Set<string>(), service: new Set<string>(), helper: new Set<string>() };
  const blockedStores = new Set<string>();
  for (const entry of proof) {
    if (entry.previous.kind !== "present") continue;
    const liveHolders = yield* input.provider.volumeHolders(entry.ref, { reclaimStaleHelpers: true });
    for (const { id, name, helper } of liveHolders) {
      const row = ownedById.get(id);
      if (helper !== true && !helperIds.has(id) && row !== undefined && removable.has(row.service))
        holderRows.add(row);
      else {
        const group =
          helper === true || helperIds.has(id)
            ? holders.helper
            : row === undefined
              ? holders.foreign
              : holders.service;
        group.add(name);
        blockedStores.add(entry.store);
      }
    }
  }
  if (blockedStores.size > 0)
    return yield* unexpectedHolder(input.plan, {
      stores: [...blockedStores],
      holders: [...holders.foreign, ...holders.service, ...holders.helper].sort(),
      confirmed: true,
      ...holders,
    });
  const storeNames = new Set(stores);
  for (const row of rows) {
    if (rowMayHold(row, rows, input.applied, storeNames) === "clear") continue;
    if (removable.has(row.service)) holderRows.add(row);
    else holders.service.add(row.nativeName ?? row.service);
  }
  if (holders.service.size > 0)
    return yield* unexpectedHolder(input.plan, {
      stores,
      holders: [...holders.service].sort(),
      confirmed: false,
      ...holders,
    });
  return { proof, holderRows };
});

const isHelperRow = (row: ServiceRuntimeInfo): boolean => row.labels?.[ROLE_LABEL] !== undefined;
