import { sha256Hex } from "@lando/sdk/digest";
import type {
  EngineIdentity,
  ProviderId,
  ReclaimableStorageInventory,
  ReclaimableStorageItem,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import type { ObservedProviderScan } from "./orphaned-data-roots.ts";
import type {
  ReclaimableStorageScan,
  RuntimeStorageOutcome,
  RuntimeStorageRow,
} from "./reclaimable-storage-schema.ts";

export * from "./reclaimable-storage-schema.ts";

type VerifiedInventory = Extract<ReclaimableStorageInventory, { readonly placement: "verified" }>;

interface ObservedReclaimableStorage {
  readonly provider: ProviderId;
  readonly engine: EngineIdentity;
  readonly inventory: VerifiedInventory;
}

const approveCommandOf = (approval: string): string => `lando apps:gc --prune --approve ${approval}`;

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

const observeReclaimableStorage = Effect.fnUntraced(function* (
  observed: ReadonlyArray<ObservedProviderScan>,
  options: { readonly detail: "summary" | "full"; readonly sizes: boolean },
): Effect.fn.Return<
  {
    readonly rows: ReadonlyArray<ObservedReclaimableStorage>;
    readonly scans: ReadonlyArray<ReclaimableStorageScan>;
  },
  never,
  RuntimeProviderRegistry
> {
  const registry = yield* RuntimeProviderRegistry;
  const rows: ObservedReclaimableStorage[] = [];
  const scans: ReclaimableStorageScan[] = [];
  for (const entry of observed) {
    const provider = entry.providerId;
    if (!entry.runtimeObserved) {
      scans.push({
        provider,
        status: "skipped",
        reason: entry.errorTag === undefined ? "runtime-not-running" : "observation-failed",
      });
      continue;
    }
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
    const inspected = yield* Effect.result(runtime.inspectReclaimableStorage(options));
    if (Result.isFailure(inspected)) {
      scans.push({
        provider,
        status: "failed",
        ...(endpoint === undefined ? {} : { endpoint }),
        errorTag: inspected.failure._tag,
        message: inspected.failure.message,
      });
      continue;
    }
    const inventory = inspected.success;
    if (inventory.placement === "unverified") {
      scans.push({
        provider,
        status: "skipped",
        reason: "unverified",
        ...(endpoint === undefined ? {} : { endpoint }),
        message: inventory.detail,
      });
      continue;
    }
    rows.push({ provider, engine: inventory.engine, inventory });
    scans.push({ provider, status: "scanned", endpoint: inventory.engine.endpoint });
  }
  return { rows, scans };
});

export const scanReclaimableRuntimeStorage = Effect.fn("ReclaimableRuntimeStorage.scan")(function* (
  observed: ReadonlyArray<ObservedProviderScan>,
) {
  const { rows: observedRows, scans } = yield* observeReclaimableStorage(observed, {
    detail: "full",
    sizes: true,
  });
  const rows: RuntimeStorageRow[] = observedRows.map(({ provider, engine, inventory }) => {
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
      ...(approval === undefined ? {} : { approval, approveCommand: approveCommandOf(approval) }),
    };
  });
  return { rows, scans };
});

export const inspectReclaimableRuntimeStorage = Effect.fn("ReclaimableRuntimeStorage.inspect")(function* (
  observed: ReadonlyArray<ObservedProviderScan>,
) {
  const { rows: observedRows, scans } = yield* observeReclaimableStorage(observed, {
    detail: "summary",
    sizes: false,
  });
  return {
    rows: observedRows.map(({ provider, engine, inventory }) => ({
      provider,
      engine,
      counts: inventory.counts,
      reportOnlyVolumes: inventory.reportOnlyVolumes,
    })),
    scans,
  };
});

export const reclaimReclaimableRuntimeStorage = Effect.fn("ReclaimableRuntimeStorage.reclaim")(
  function* (input: {
    readonly approved: ReadonlyArray<RuntimeStorageRow>;
    readonly observed: ReadonlyArray<ObservedProviderScan>;
  }) {
    if (input.approved.length === 0) return { outcomes: [] as RuntimeStorageOutcome[] };
    const fresh = yield* scanReclaimableRuntimeStorage(input.observed);
    const registry = yield* RuntimeProviderRegistry;
    const outcomes: RuntimeStorageOutcome[] = [];
    for (const row of input.approved) {
      const approval = row.approval;
      if (approval === undefined) continue;
      const freshRow = fresh.rows.find(
        (candidate) => candidate.provider === row.provider && candidate.approval === approval,
      );
      if (freshRow === undefined || freshRow.approval === undefined || freshRow.items.length === 0) {
        outcomes.push({
          provider: row.provider,
          approval,
          outcomes: [],
          reason: "Evidence changed after confirmation; run apps:gc again.",
        });
        continue;
      }
      const selected = yield* Effect.result(registry.select(row.provider));
      if (Result.isFailure(selected)) {
        outcomes.push({
          provider: row.provider,
          approval,
          outcomes: [],
          reason: selected.failure.message,
        });
        continue;
      }
      const remove = selected.success.removeReclaimableStorage;
      if (remove === undefined) {
        outcomes.push({
          provider: row.provider,
          approval,
          outcomes: [],
          reason: "The provider no longer declares private runtime storage removal.",
        });
        continue;
      }
      const removal = yield* Effect.result(remove(freshRow.items, freshRow.engine));
      if (Result.isFailure(removal)) {
        outcomes.push({
          provider: row.provider,
          approval,
          outcomes: [],
          reason: removal.failure.message,
        });
        continue;
      }
      if (removal.success.placement === "unverified") {
        outcomes.push({
          provider: row.provider,
          approval,
          outcomes: [],
          reason: removal.success.detail,
        });
        continue;
      }
      outcomes.push({
        provider: row.provider,
        approval,
        outcomes: removal.success.outcomes,
      });
    }
    return { outcomes };
  },
);
