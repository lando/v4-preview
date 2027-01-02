import { APP_LABEL } from "@lando/container-runtime/labels";
import { readCurrentEngine } from "@lando/sdk/engine-placement";
import type { CommandConfirmationError } from "@lando/sdk/errors";
import { SnapshotGcReport, type VolumeSnapshotArtifact } from "@lando/sdk/schema";
import {
  DataMover,
  RuntimeProvider,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { Effect } from "effect";
import { runtimeOnline } from "../providers/runtime-observation.ts";

export { SnapshotGcReport as SnapshotGcReportResultSchema };

type ProviderRow = SnapshotGcReport["providers"][number];

const providerRow = (
  provider: RuntimeProviderShape,
  artifacts: ReadonlyArray<VolumeSnapshotArtifact>,
  failure: { readonly message: string } | undefined,
): ProviderRow => ({
  provider: provider.id,
  ...(failure === undefined
    ? { status: "checked" as const }
    : { status: "failed" as const, error: failure.message }),
  orphans: artifacts.map(({ ref, createdAt, labels }) => ({
    id: ref.id,
    provider: ref.provider,
    sizeBytes: ref.sizeBytes,
    createdAt,
    ...(labels[APP_LABEL] === undefined ? {} : { app: labels[APP_LABEL] }),
  })),
});

const gcReport = (
  providers: ReadonlyArray<ProviderRow>,
  prune: boolean,
  removedCount: number,
): SnapshotGcReport => {
  const orphans = providers.flatMap((provider) => provider.orphans);
  return {
    providers,
    totalCount: orphans.length,
    totalBytes: orphans.reduce((sum, orphan) => sum + orphan.sizeBytes, 0),
    removedCount,
    prune,
  };
};

export interface SnapshotGcOptions {
  readonly prune?: boolean;
  /**
   * Approves deleting exactly the orphans in this report, before any is deleted. Not called when
   * there are none. Without it, `prune` deletes every orphan found.
   */
  readonly confirmPrune?: (report: SnapshotGcReport) => Effect.Effect<void, CommandConfirmationError>;
}

export const snapshotGc = Effect.fn("Operations.snapshotGc")(function* (options: SnapshotGcOptions = {}) {
  const registry = yield* RuntimeProviderRegistry;
  const mover = yield* DataMover;
  const prune = options.prune === true;
  const found: Array<{
    row: ProviderRow;
    readonly provider?: RuntimeProviderShape;
    readonly artifacts: ReadonlyArray<VolumeSnapshotArtifact>;
  }> = [];
  for (const id of yield* registry.list) {
    const selected = yield* Effect.result(registry.select(id));
    if (selected._tag === "Failure") {
      found.push({
        row: { provider: String(id), status: "unavailable", orphans: [], error: selected.failure.message },
        artifacts: [],
      });
      continue;
    }
    const provider = selected.success;
    if (provider.capabilities.volumeSnapshot !== "native") continue;
    const running = yield* Effect.result(runtimeOnline(provider));
    if (running._tag === "Failure" || !running.success) {
      found.push({
        row: {
          provider: provider.id,
          status: "unavailable",
          orphans: [],
          ...(running._tag === "Failure" ? { error: running.failure.message } : {}),
        },
        artifacts: [],
      });
      continue;
    }
    if (provider.readEngineIdentity !== undefined && (yield* readCurrentEngine(provider)) === undefined) {
      found.push({
        row: {
          provider: provider.id,
          status: "unavailable",
          orphans: [],
          error:
            "Could not verify the running provider's storage identity. Run `lando doctor` to check the runtime and reconnect the engine that holds the snapshots.",
        },
        artifacts: [],
      });
      continue;
    }
    // One provider's broken API must not hide the others' results, so failures stay per provider.
    const listed = yield* Effect.result(
      mover.findOrphanedSnapshots.pipe(Effect.provideService(RuntimeProvider, provider)),
    );
    const artifacts = listed._tag === "Success" ? listed.success : [];
    found.push({
      row: providerRow(provider, artifacts, listed._tag === "Failure" ? listed.failure : undefined),
      provider,
      artifacts,
    });
  }

  const report = gcReport(
    found.map(({ row }) => row),
    prune,
    0,
  );
  if (!prune || report.totalCount === 0) return report;
  yield* options.confirmPrune?.(report) ?? Effect.void;

  let removedCount = 0;
  for (const entry of found) {
    const { provider, artifacts } = entry;
    if (provider === undefined) continue;
    const removed = yield* Effect.result(
      Effect.forEach(
        artifacts,
        (artifact) =>
          Effect.tap(mover.removeOrphanedSnapshot(artifact), () => Effect.sync(() => void removedCount++)),
        { discard: true },
      ).pipe(Effect.provideService(RuntimeProvider, provider)),
    );
    if (removed._tag === "Failure") entry.row = providerRow(provider, artifacts, removed.failure);
  }
  return gcReport(
    found.map(({ row }) => row),
    prune,
    removedCount,
  );
});
