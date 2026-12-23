import { describe, expect, test } from "bun:test";
import { AbsolutePath, AppId, ServiceName, SnapshotInfo } from "@lando/sdk/schema";
import { DateTime } from "effect";

import { renderRecoveryHint } from "../src/commands/recovery-hint.ts";
import { renderDbSnapshots } from "../src/commands/snapshots.ts";

describe("db:snapshots output", () => {
  test("shows recovery metadata needed to choose a snapshot", () => {
    // Given
    const snapshot = SnapshotInfo.make({
      id: "snap-before-upgrade",
      store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
      digest: "sha256:test",
      sizeBytes: 1_572_864,
      createdAt: DateTime.makeUnsafe("2026-09-11T10:00:00Z"),
      label: "before-upgrade",
      owner: {
        appRoot: AbsolutePath.make("/workspace/sql-app"),
        ownerKey: "owner:sql-app",
        repoGroupKey: "repository:sql-app",
      },
      metadata: {
        service: ServiceName.make("database"),
        volumeInstanceId: "volume-instance:database",
        family: "mysql",
        version: "8.4",
        imageIdentity: "sha256:mysql-runtime",
        recoveryReason: "manual",
      },
    });

    // When
    const output = renderDbSnapshots(
      { service: "database", snapshots: [snapshot], steps: [] },
      Date.parse("2026-09-12T10:00:00Z"),
    );

    // Then
    expect(output).toContain("snap-before-upgrade");
    expect(output).toContain("1.5 MiB");
    expect(output).toContain("1d");
    expect(output).toContain("mysql 8.4");
    expect(output).toContain("before-upgrade");
    expect(output).toContain("manual");
    expect(output).toContain("owner:sql-app");
    expect(output).toContain("repository:sql-app");
    expect(output).toContain("/workspace/sql-app");
  });

  test("shows a user's snapshot and a restore point as restoring into the same version", () => {
    const point = (id: string, metadata: SnapshotInfo["metadata"]) =>
      SnapshotInfo.make({
        id,
        store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
        digest: "sha256:test",
        sizeBytes: 1024,
        createdAt: DateTime.makeUnsafe("2026-09-11T10:00:00Z"),
        owner: { appRoot: AbsolutePath.make("/workspace/sql-app"), ownerKey: "owner:sql-app" },
        ...(metadata === undefined ? {} : { metadata }),
      });
    const base = {
      service: ServiceName.make("database"),
      volumeInstanceId: "volume-instance:database",
      imageIdentity: "sha256:runtime",
    };
    const lines = renderDbSnapshots(
      {
        service: "database",
        steps: [],
        snapshots: [
          point("snap-user", {
            ...base,
            family: "postgres",
            version: "16.16 (Debian 16.16-1.pgdg120+1)",
            recoveryReason: "manual",
          }),
          point("snap-upgrade", {
            ...base,
            family: "postgres",
            dataVersion: { label: "PostgreSQL", series: "16", source: "record" },
            recoveryReason: "upgrade",
          }),
          point("snap-mongo", { ...base, family: "mongodb", version: "7.0.14", recoveryReason: "manual" }),
        ],
      },
      Date.parse("2026-09-12T10:00:00Z"),
    ).split("\n");
    const row = (id: string) => lines.find((line) => line.includes(id)) ?? "";
    expect(row("snap-user")).toMatch(/postgres 16\.16\s+postgres 16\s/u);
    expect(row("snap-upgrade")).toMatch(/postgres 16\s+postgres 16\s/u);
    expect(row("snap-mongo")).toMatch(/mongodb 7\.0\.14\s+same image/u);
  });

  test("shows family (unverified) for an offline snapshot captured without a series", () => {
    const snapshot = SnapshotInfo.make({
      id: "snap-offline-unverified",
      store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
      digest: "sha256:test",
      sizeBytes: 1024,
      createdAt: DateTime.makeUnsafe("2026-09-11T10:00:00Z"),
      owner: {
        appRoot: AbsolutePath.make("/workspace/sql-app"),
        ownerKey: "owner:sql-app",
      },
      metadata: {
        capture: "offline-volume",
        service: ServiceName.make("database"),
        volumeInstanceId: "volume-instance:database",
        family: "mysql",
        recoveryReason: "restore",
      },
    });
    const output = renderDbSnapshots(
      { service: "database", snapshots: [snapshot], steps: [] },
      Date.parse("2026-09-12T10:00:00Z"),
    );
    expect(output).toContain("mysql (unverified)");
    expect(output).not.toContain("mysql unknown");
  });
});

describe("recovery hint", () => {
  test("names the restored snapshot and a runnable undo command for the saved recovery snapshot", () => {
    const text = renderRecoveryHint({
      service: "database",
      snapshotId: "snap-restored",
      recoverySnapshotId: "snap-undo",
      steps: [],
    });
    expect(text.split("\n")[0]).toContain("snap-restored");
    expect(text).toContain("lando db:restore snap-undo --service database --yes");
  });

  test("names each kind of change Lando made to an imported or seeded dump", () => {
    const adjusted = renderRecoveryHint({
      service: "database",
      seedStatus: "seeded",
      dumpAdjustments: [
        { kind: "sandbox-line", count: 1 },
        { kind: "definer", count: 2 },
        { kind: "replication", count: 3 },
        { kind: "collation", from: "from_ci", to: "to_ci", basis: "approximation", count: 4 },
      ],
      steps: [],
    });
    expect(adjusted.split("\n")[0]).toContain("database");
    expect(adjusted).toContain("sandbox line");
    expect(adjusted).toContain("2 DEFINER clauses");
    expect(adjusted).toContain("3 replication statements");
    expect(adjusted).toMatch(/from_ci to to_ci in 4 places.*sort or compare differently/su);
    expect(renderRecoveryHint({ service: "database", seedStatus: "seeded", steps: [] })).toBe("");
  });

  test("prints nothing when no recovery snapshot was taken", () => {
    expect(renderRecoveryHint({ service: "database", recoverySkipped: "database-missing", steps: [] })).toBe(
      "",
    );
  });
});
