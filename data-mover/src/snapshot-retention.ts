import type { SnapshotInfo } from "@lando/sdk/schema";
import { Context, Effect } from "effect";

// A held standalone snapshot has no checkpoint ID. Exclude it before counting retention
// slots, without hiding it from normal listings, restore, orphan detection or owner purge.
export const SnapshotRetention = Context.Reference<boolean>("@lando/data-mover/SnapshotRetention", {
  defaultValue: () => false,
});

export const forSnapshotRetention = <E, R>(listing: Effect.Effect<readonly SnapshotInfo[], E, R>) =>
  Effect.provideService(listing, SnapshotRetention, true);
