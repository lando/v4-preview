import { forSnapshotRetention } from "@lando/data-mover/snapshot-retention";
import {
  type SnapshotFilter,
  type SnapshotInfo,
  snapshotHandle,
  snapshotInPruneBucket,
} from "@lando/sdk/schema";
import { Effect } from "effect";

import type { SqlMover } from "./actions.ts";

export const DEFAULT_SNAPSHOT_KEEP_LATEST = 3;

export const listForRetention = (mover: Pick<SqlMover, "listSnapshots">, filter: SnapshotFilter) =>
  forSnapshotRetention(mover.listSnapshots(filter));

/** Catalog identity of a snapshot, independent of the scope that listed it. */
const snapshotCatalogKey = (snapshot: SnapshotInfo): string =>
  JSON.stringify([
    snapshot.owner.appRoot,
    snapshot.owner.ownerKey,
    snapshot.store.app,
    snapshot.store.store,
    snapshot.store.scope,
    snapshot.id,
  ]);

/**
 * `db:snapshots:prune` apply re-lists the scope and removes only confirmed candidates that are still
 * catalogued unchanged. A snapshot saved while the prompt was open shifts the keep-latest window but
 * was never confirmed, so it and every snapshot the window now pushes out survive.
 */
export const removeConfirmedSnapshots = Effect.fnUntraced(function* (
  mover: Pick<SqlMover, "listSnapshots" | "removeSnapshot">,
  filter: SnapshotFilter,
  confirmed: {
    readonly snapshots: ReadonlyArray<SnapshotInfo>;
    readonly recovery: boolean;
    readonly includeUpgrade?: boolean;
  },
) {
  const approved = new Map(confirmed.snapshots.map((snapshot) => [snapshotCatalogKey(snapshot), snapshot]));
  const current = yield* listForRetention(mover, filter);
  const unchanged = current.filter((snapshot) => {
    const previous = approved.get(snapshotCatalogKey(snapshot));
    return (
      previous !== undefined &&
      snapshot.digest === previous.digest &&
      snapshot.metadata?.family === previous.metadata?.family &&
      snapshot.metadata?.path === previous.metadata?.path &&
      snapshotInPruneBucket(snapshot, confirmed.recovery, confirmed.includeUpgrade)
    );
  });
  const removed = yield* Effect.forEach(unchanged, (snapshot) =>
    mover.removeSnapshot(snapshotHandle(snapshot)).pipe(
      Effect.as(snapshot.id),
      Effect.catchTag("DataTransferError", (failure) =>
        Effect.gen(function* () {
          if (failure.operation !== "remove-checkpoint-member") return yield* failure;
          const latest = yield* listForRetention(mover, filter);
          const key = snapshotCatalogKey(snapshot);
          const stillEligible = latest.some(
            (info) => snapshotCatalogKey(info) === key && (info.checkpointRefs?.length ?? 0) === 0,
          );
          if (stillEligible) return yield* failure;
        }),
      ),
    ),
  );
  return removed.filter((id) => id !== undefined);
});
