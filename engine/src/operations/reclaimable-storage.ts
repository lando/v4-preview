import { sha256Hex } from "@lando/sdk/digest";
import { readCurrentEngine } from "@lando/sdk/engine-placement";
import type {
  EngineIdentity,
  ProviderId,
  ReclaimableStorageInventory,
  ReclaimableStorageItem,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { withBuiltArtifactsLock } from "../services/build-artifact-lock.ts";
import type { ObservedProviderScan } from "./orphaned-data-roots.ts";
import {
  type ReclaimableImageProtections,
  protectedReclaimableImageIds,
  readReclaimableImageProtections,
} from "./reclaimable-storage-protection.ts";
import type {
  ReclaimableStorageScan,
  RuntimeStorageItemOutcome,
  RuntimeStorageOutcome,
  RuntimeStorageRow,
} from "./reclaimable-storage-schema.ts";

export * from "./reclaimable-storage-schema.ts";

type VerifiedInventory = Extract<ReclaimableStorageInventory, { readonly placement: "verified" }>;

interface ObservedReclaimableStorage {
  readonly provider: ProviderId;
  readonly engine: EngineIdentity;
  readonly inventory: VerifiedInventory;
  readonly message?: string;
}

interface FailureFields {
  readonly errorTag: string;
  readonly message: string;
}

const failureFields = (failure: { readonly _tag: string; readonly message: string }): FailureFields => ({
  errorTag: failure._tag,
  message: failure.message,
});

const runtimeApprovalOf = (input: {
  readonly provider: string;
  readonly engine: EngineIdentity;
  readonly items: ReadonlyArray<ReclaimableStorageItem>;
}): string => {
  const key = JSON.stringify([
    input.provider,
    input.engine.fingerprint,
    input.items.map((item) => `${item.kind}:${item.id}`).sort(),
  ]);
  return `v1:${sha256Hex(key).slice(0, 32)}`;
};

const filterProtectedInventory = (
  inventory: VerifiedInventory,
  protections: ReclaimableImageProtections,
): VerifiedInventory => {
  const items = inventory.items;
  if (items === undefined) {
    return protections.liveBuildClaim || protections.imageIds.size > 0
      ? { ...inventory, counts: { ...inventory.counts, danglingImage: 0 } }
      : inventory;
  }
  const protectedIds = protectedReclaimableImageIds(items, protections);
  const images = items.filter((item) => item.kind === "untagged-image");
  const parents = new Set(images.flatMap((item) => (item.parent === undefined ? [] : [item.parent])));
  const protectedDangling = images.filter(
    (item) => !parents.has(item.id) && protectedIds.has(item.id),
  ).length;
  const kept = items.filter((item) => item.kind === "anonymous-volume" || !protectedIds.has(item.id));
  return {
    ...inventory,
    counts: {
      anonymousVolume: inventory.counts.anonymousVolume,
      danglingImage: Math.max(0, inventory.counts.danglingImage - protectedDangling),
    },
    items: kept,
  };
};

const inspectProviderStorage = Effect.fnUntraced(function* (
  inspect: NonNullable<RuntimeProviderShape["inspectReclaimableStorage"]>,
  options: { readonly sizes: boolean },
) {
  const inspected = yield* Effect.result(inspect({ detail: "full", sizes: options.sizes }));
  if (Result.isFailure(inspected)) {
    return { kind: "failed" as const, failure: failureFields(inspected.failure) };
  }
  if (inspected.success.placement === "unverified") {
    return { kind: "unverified" as const, detail: inspected.success.detail };
  }
  const protections = yield* Effect.result(readReclaimableImageProtections());
  if (Result.isFailure(protections)) {
    const inventory = inspected.success;
    const { items } = inventory;
    return {
      kind: "verified" as const,
      inventory: {
        ...inventory,
        counts: { ...inventory.counts, danglingImage: 0 },
        ...(items === undefined ? {} : { items: items.filter((item) => item.kind === "anonymous-volume") }),
      },
      protectionFailure: {
        errorTag: protections.failure._tag,
        message: `Untagged images were not offered because Lando could not read its build or snapshot records: ${protections.failure.message}`,
      },
    };
  }
  return {
    kind: "verified" as const,
    inventory: filterProtectedInventory(inspected.success, protections.success),
    protectionFailure: undefined,
  };
});
const observeReclaimableStorage = Effect.fnUntraced(function* (
  observed: ReadonlyArray<ObservedProviderScan>,
  options: { readonly sizes: boolean },
) {
  const registry = yield* RuntimeProviderRegistry;
  const rows: ObservedReclaimableStorage[] = [];
  const scans: ReclaimableStorageScan[] = [];
  for (const entry of observed) {
    const provider = entry.providerId;
    const selected = yield* Effect.result(registry.select(provider));
    if (Result.isFailure(selected)) {
      scans.push({
        provider,
        status: "failed",
        errorTag: selected.failure._tag,
        message: selected.failure.message,
      });
      continue;
    }
    const runtime = selected.success;
    const endpoint = runtime.engineIdentity?.endpoint;
    if (
      runtime.capabilities.privateStorageReclaim !== true ||
      runtime.inspectReclaimableStorage === undefined ||
      runtime.removeReclaimableStorage === undefined
    ) {
      scans.push({
        provider,
        status: "skipped",
        reason: "unsupported",
        ...(endpoint === undefined ? {} : { endpoint }),
      });
      continue;
    }
    if (!entry.runtimeObserved) {
      scans.push({
        provider,
        status: "skipped",
        reason: entry.errorTag === undefined ? "runtime-not-running" : "observation-failed",
      });
      continue;
    }
    const result = yield* inspectProviderStorage(runtime.inspectReclaimableStorage, options);
    if (result.kind === "failed") {
      scans.push({
        provider,
        status: "failed",
        ...(endpoint === undefined ? {} : { endpoint }),
        ...result.failure,
      });
      continue;
    }
    if (result.kind === "unverified") {
      scans.push({
        provider,
        status: "skipped",
        reason: "unverified",
        ...(endpoint === undefined ? {} : { endpoint }),
        message: result.detail,
      });
      continue;
    }
    const { inventory, protectionFailure } = result;
    const { engine } = inventory;
    if (
      runtime.readEngineIdentity !== undefined &&
      (yield* readCurrentEngine(runtime))?.fingerprint !== engine.fingerprint
    ) {
      scans.push({
        provider,
        status: "skipped",
        reason: "unverified",
        message: "The Podman storage marker could not be verified against the inventory.",
      });
      continue;
    }
    rows.push({
      provider,
      engine,
      inventory,
      ...(protectionFailure === undefined ? {} : { message: protectionFailure.message }),
    });
    scans.push(
      protectionFailure === undefined
        ? { provider, status: "scanned", endpoint: engine.endpoint }
        : { provider, status: "failed", endpoint: engine.endpoint, ...protectionFailure },
    );
  }
  return { rows, scans };
});

export const scanReclaimableRuntimeStorage = Effect.fn("ReclaimableRuntimeStorage.scan")(function* (
  observed: ReadonlyArray<ObservedProviderScan>,
) {
  const { rows: observedRows, scans } = yield* observeReclaimableStorage(observed, { sizes: true });
  const rows: RuntimeStorageRow[] = observedRows.map(({ provider, engine, inventory, message }) => {
    const items = inventory.items ?? [];
    const totalBytes =
      items.length === 0 || !items.some((item) => item.sizeBytes !== undefined)
        ? undefined
        : items.reduce((total, item) => total + (item.sizeBytes ?? 0), 0);
    const approval = items.length === 0 ? undefined : runtimeApprovalOf({ provider, engine, items });
    return {
      provider,
      engine,
      items,
      ...(totalBytes === undefined ? {} : { totalBytes }),
      ...(inventory.sizesPartial === true ? { sizesPartial: true } : {}),
      reportOnlyVolumes: inventory.reportOnlyVolumes,
      ...(message === undefined ? {} : { message }),
      ...(approval === undefined
        ? {}
        : { approval, approveCommand: `lando apps:gc --prune --approve ${approval}` }),
    };
  });
  return { rows, scans };
});

export const inspectReclaimableRuntimeStorage = Effect.fn("ReclaimableRuntimeStorage.inspect")(function* (
  observed: ReadonlyArray<ObservedProviderScan>,
) {
  const { rows: observedRows, scans } = yield* observeReclaimableStorage(observed, { sizes: false });
  return {
    rows: observedRows.map(({ provider, engine, inventory, message }) => ({
      provider,
      engine,
      counts: inventory.counts,
      reportOnlyVolumes: inventory.reportOnlyVolumes,
      ...(message === undefined ? {} : { message }),
    })),
    scans,
  };
});

interface PreparedRuntimeStorage {
  readonly provider: ProviderId;
  readonly approval: string;
  readonly engine: EngineIdentity;
  readonly items: ReadonlyArray<ReclaimableStorageItem>;
}

type PreparedRuntimeStorageEntry =
  | { readonly plan: PreparedRuntimeStorage }
  | { readonly outcome: RuntimeStorageOutcome };

const outcomeOf = (
  provider: ProviderId,
  approval: string,
  outcomes: ReadonlyArray<RuntimeStorageItemOutcome>,
  reason?: string,
): RuntimeStorageOutcome => ({
  provider,
  approval,
  outcomes,
  ...(reason === undefined ? {} : { reason }),
});

export const prepareReclaimableRuntimeStorage = Effect.fn("ReclaimableRuntimeStorage.prepare")(
  function* (input: {
    readonly approved: ReadonlyArray<RuntimeStorageRow>;
    readonly observed: ReadonlyArray<ObservedProviderScan>;
  }) {
    if (input.approved.length === 0) return [];
    const fresh = yield* scanReclaimableRuntimeStorage(input.observed);
    const entries: PreparedRuntimeStorageEntry[] = [];
    for (const row of input.approved) {
      const approval = row.approval;
      if (approval === undefined) continue;
      const freshRow = fresh.rows.find(
        (candidate) => candidate.provider === row.provider && candidate.approval === approval,
      );
      if (freshRow === undefined) {
        entries.push({
          outcome: outcomeOf(
            row.provider,
            approval,
            [],
            "Evidence changed after confirmation; run apps:gc again.",
          ),
        });
        continue;
      }
      entries.push({
        plan: {
          provider: row.provider,
          approval,
          engine: freshRow.engine,
          items: freshRow.items,
        },
      });
    }
    return entries;
  },
);

/** Order untagged image children before their parents so each single-item removal can proceed. */
const removalOrder = (
  items: ReadonlyArray<ReclaimableStorageItem>,
): ReadonlyArray<ReclaimableStorageItem> => {
  const volumes = items.filter((item) => item.kind === "anonymous-volume");
  const images = items.filter((item) => item.kind === "untagged-image");
  const ids = new Set(images.map((item) => item.id));
  const children = new Map<string, Set<string>>();
  for (const item of images) {
    if (item.parent === undefined || !ids.has(item.parent)) continue;
    const set = children.get(item.parent) ?? new Set<string>();
    set.add(item.id);
    children.set(item.parent, set);
  }
  const remaining = new Map<string, number>();
  for (const item of images) remaining.set(item.id, children.get(item.id)?.size ?? 0);
  const orderedIds: string[] = [];
  let progress = true;
  while (progress) {
    progress = false;
    for (const item of images) {
      if (orderedIds.includes(item.id) || (remaining.get(item.id) ?? 0) > 0) continue;
      orderedIds.push(item.id);
      progress = true;
      for (const [parent, dependents] of children) {
        if (dependents.has(item.id)) remaining.set(parent, Math.max(0, (remaining.get(parent) ?? 1) - 1));
      }
    }
  }
  for (const item of images) if (!orderedIds.includes(item.id)) orderedIds.push(item.id);
  const byId = new Map(images.map((item) => [item.id, item]));
  return [
    ...volumes,
    ...orderedIds.flatMap((id) => {
      const item = byId.get(id);
      return item === undefined ? [] : [item];
    }),
  ];
};

const reclaimPreparedPlan = Effect.fnUntraced(function* (plan: PreparedRuntimeStorage) {
  const locked = yield* Effect.result(
    withBuiltArtifactsLock(
      Effect.gen(function* () {
        const registry = yield* RuntimeProviderRegistry;
        const selected = yield* Effect.result(registry.select(plan.provider));
        if (Result.isFailure(selected)) {
          return outcomeOf(plan.provider, plan.approval, [], selected.failure.message);
        }
        const runtime = selected.success;
        if (
          runtime.capabilities.privateStorageReclaim !== true ||
          runtime.removeReclaimableStorage === undefined
        ) {
          return outcomeOf(
            plan.provider,
            plan.approval,
            [],
            "The provider no longer declares private runtime storage removal.",
          );
        }
        const outcomes = new Map<string, RuntimeStorageItemOutcome>();
        let failureReason: string | undefined;
        for (const item of removalOrder(plan.items)) {
          const key = `${item.kind}:${item.id}`;
          if (item.kind === "untagged-image") {
            const protections = yield* Effect.result(readReclaimableImageProtections());
            if (Result.isFailure(protections)) {
              failureReason = protections.failure.message;
              break;
            }
            if (protectedReclaimableImageIds(plan.items, protections.success).has(item.id)) {
              outcomes.set(key, {
                kind: item.kind,
                id: item.id,
                outcome: "changed",
                reason:
                  "An active build claim, recorded build result, or saved snapshot protects this image.",
              });
              continue;
            }
          }
          if (
            runtime.readEngineIdentity !== undefined &&
            (yield* readCurrentEngine(runtime))?.fingerprint !== plan.engine.fingerprint
          ) {
            failureReason = "The current storage marker no longer matches the approved inventory.";
            break;
          }
          const removal = yield* Effect.result(runtime.removeReclaimableStorage([item], plan.engine));
          if (Result.isFailure(removal)) {
            failureReason = removal.failure.message;
            break;
          }
          if (removal.success.placement === "unverified") {
            failureReason = removal.success.detail;
            break;
          }
          const removed = removal.success.outcomes.find(
            (outcome) => outcome.kind === item.kind && outcome.id === item.id,
          );
          outcomes.set(
            key,
            removed === undefined
              ? {
                  kind: item.kind,
                  id: item.id,
                  outcome: "changed",
                  reason: "The provider returned no outcome for this item.",
                }
              : {
                  kind: item.kind,
                  id: item.id,
                  outcome: removed.outcome,
                  ...(removed.reason === undefined ? {} : { reason: removed.reason }),
                },
          );
          if (removed?.outcome === "failed") {
            failureReason = removed.reason ?? "Private runtime storage removal failed.";
            break;
          }
        }
        const ordered = plan.items.flatMap((item) => {
          const outcome = outcomes.get(`${item.kind}:${item.id}`);
          return outcome === undefined ? [] : [outcome];
        });
        return outcomeOf(plan.provider, plan.approval, ordered, failureReason);
      }),
    ),
  );
  return Result.isSuccess(locked)
    ? locked.success
    : outcomeOf(plan.provider, plan.approval, [], locked.failure.message);
});

export const reclaimPreparedRuntimeStorage = Effect.fn("ReclaimableRuntimeStorage.reclaimPrepared")(
  function* (entries: ReadonlyArray<PreparedRuntimeStorageEntry>) {
    const outcomes: RuntimeStorageOutcome[] = [];
    for (const entry of entries) {
      outcomes.push("outcome" in entry ? entry.outcome : yield* reclaimPreparedPlan(entry.plan));
    }
    return outcomes;
  },
);
