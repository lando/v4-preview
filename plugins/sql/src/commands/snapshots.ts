import { confirmedSeries, snapshotDataSeries } from "@lando/container-runtime/snapshot-data-series";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import type { SnapshotMetadata } from "@lando/sdk/schema";
import { Renderer } from "@lando/sdk/services";
import { type UiDocument, type UiTableCell, formatPlainUiDocument, uiDocument, uiTable } from "@lando/sdk/ui";
import { ByteSize, Clock, DateTime, Effect } from "effect";

import { familySeriesDepth } from "../restore-data-series.ts";
import { dbCommandRedactionTokens, dbInputFromCommand, runDbCommand } from "../run.ts";
import { type DbSnapshotsResult, DbSnapshotsResult as DbSnapshotsResultSchema } from "../schemas.ts";

const formatSnapshotAge = (createdAtMs: number, nowMs: number): string => {
  const seconds = Math.max(0, Math.floor((nowMs - createdAtMs) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};

/** What the snapshot holds, and what `db:restore` needs the service to be set to. */
const describeSnapshot = (
  metadata: SnapshotMetadata | undefined,
  restoreMatch: DbSnapshotsResult["restoreMatch"],
): { readonly version: string; readonly restoresInto: string } => {
  if (metadata === undefined) return { version: "unknown", restoresInto: "unknown" };
  const { family } = metadata;
  // Servers append build details, such as `16.16 (Debian 16.16-1.pgdg120+1)`.
  const server = metadata.version?.split(/[\s-]/u)[0];
  const resolved = snapshotDataSeries(metadata, familySeriesDepth(family));
  const series = confirmedSeries(resolved);
  const known = server ?? resolved?.series;
  return {
    version:
      known === undefined
        ? `${family} (unverified)`
        : `${family} ${known}${server === undefined && series === undefined ? " (unverified)" : ""}`,
    restoresInto:
      metadata.path !== undefined
        ? "same file"
        : series !== undefined && restoreMatch !== "image"
          ? `${family} ${series}`
          : metadata.version !== undefined || restoreMatch === "image"
            ? "same image"
            : "unverified",
  };
};

export const buildDbSnapshotsDocument = (result: DbSnapshotsResult, nowMs: number): UiDocument => {
  const snapshots = result.snapshots ?? [];
  const rows: ReadonlyArray<ReadonlyArray<UiTableCell>> = snapshots.map((snapshot) => {
    const metadata = snapshot.metadata;
    const ownership = [snapshot.owner.ownerKey, snapshot.owner.repoGroupKey, snapshot.owner.appRoot]
      .filter((value) => value !== undefined)
      .join(" | ");
    const size = ByteSize.format(ByteSize.bytes(snapshot.sizeBytes));
    const age = formatSnapshotAge(DateTime.toEpochMillis(snapshot.createdAt), nowMs);
    const { version, restoresInto } = describeSnapshot(metadata, result.restoreMatch);
    return [
      snapshot.id,
      version,
      restoresInto,
      size,
      age,
      snapshot.label ?? "-",
      metadata?.recoveryReason ?? "unknown",
      ownership,
    ];
  });
  return uiDocument({
    title: `Snapshots · ${result.service}`,
    tone: "info",
    blocks: [
      uiTable(
        [
          "ID",
          "VERSION",
          "RESTORES INTO",
          { label: "SIZE", align: "right" },
          { label: "AGE", align: "right" },
          "LABEL",
          "REASON",
          "OWNERSHIP",
        ],
        rows,
        { empty: `No snapshots found for ${result.service}.` },
      ),
    ],
    footer: `${snapshots.length} ${snapshots.length === 1 ? "snapshot" : "snapshots"}`,
  });
};

export const renderDbSnapshots = (result: DbSnapshotsResult, nowMs: number): string =>
  formatPlainUiDocument(buildDbSnapshotsDocument(result, nowMs));

const render: NonNullable<ExecutableCommandSpec<DbSnapshotsResult>["render"]> = Effect.fnUntraced(function* ({
  result,
}) {
  const renderer = yield* Renderer;
  const nowMs = yield* Clock.currentTimeMillis;
  yield* renderer.output.document(buildDbSnapshotsDocument(result, nowMs));
});

export const spec = {
  id: "db:snapshots",
  namespace: "db",
  bootstrap: "app",
  flags: {
    service: { type: "string", description: "Database service to list." },
    "from-app": { type: "string", description: "Explicit source app id." },
    "from-path": { type: "string", description: "Explicit canonical source app root." },
  },
  resultSchema: DbSnapshotsResultSchema,
  redactionTokens: dbCommandRedactionTokens,
  run: (input) => runDbCommand(dbInputFromCommand("snapshots", input)),
  render,
} as const satisfies ExecutableCommandSpec<DbSnapshotsResult>;
