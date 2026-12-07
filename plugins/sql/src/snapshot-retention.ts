import {
  type SnapshotFilter,
  type SnapshotInfo,
  snapshotHandle,
  snapshotInPruneBucket,
} from "@lando/sdk/schema";
import { Effect } from "effect";

import type { SqlMover } from "./actions.ts";

export const DEFAULT_SNAPSHOT_KEEP_LATEST = 3;

/** Catalog identity of a snapshot, independent of the scope that listed it. */
const snapshotCatalogKey = (snapshot: SnapshotInfo): string =>
  JSON.stringify([
    snapshot.owner.appRoot,
    snapshot.owner.ownerKey,
    snapshot.store.app,
    snapshot.store.store,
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
  const current = yield* mover.listSnapshots(filter);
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
  return yield* Effect.forEach(unchanged, (snapshot) =>
    mover.removeSnapshot(snapshotHandle(snapshot)).pipe(Effect.as(snapshot.id)),
  );
});
