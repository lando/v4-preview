import { expect, test } from "bun:test";
import { makeTestDataMover } from "@lando/data-mover/testing";
import { ProviderId, SnapshotGcReport, type VolumeSnapshotArtifact } from "@lando/sdk/schema";
import { DataMover, RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";
import {
  failOnFailedProvider,
  metaSnapshotsGcSpec,
  snapshotGcOptionsFromInput,
} from "../../src/cli/command-specs/meta-basic";
import { orphanedSnapshotsDoctor } from "../../src/cli/commands/doctor-orphaned-snapshots";
import { renderSnapshotForget, renderSnapshotGcReport } from "../../src/cli/commands/snapshots-gc";

test("a record preview names the image at risk without claiming it exists", () => {
  const output = renderSnapshotForget({
    id: "point",
    app: "shop",
    store: "files",
    ownerKey: "a".repeat(64),
    digest: "sha256:image",
    forgotten: false,
    imageStatus: "unknown",
  });
  for (const phrase of [
    "Preview only",
    "record point",
    "store files",
    "shop",
    "restore list",
    "sha256:image may remain",
    "snapshots:gc --prune",
  ])
    expect(output).toContain(phrase);
});

const orphan: VolumeSnapshotArtifact = {
  ref: { provider: "test", id: "orphan", digest: "sha256:orphan", sizeBytes: 1024, format: "native" },
  createdAt: DateTime.makeUnsafe(0),
  labels: {},
};
const runDoctor = (artifacts: ReadonlyArray<VolumeSnapshotArtifact>, running = true) =>
  Effect.runPromise(
    orphanedSnapshotsDoctor((text) => text).pipe(
      Effect.provideService(DataMover, {
        ...makeTestDataMover().service,
        findOrphanedSnapshots: Effect.succeed(artifacts),
      }),
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("test")]),
          select: () =>
            Effect.succeed({
              ...TestRuntimeProvider,
              getStatus: Effect.succeed({ state: running ? "running" : "idle" }),
              ensureReady: Effect.die("must not start"),
            }),
        }),
      ),
    ),
  );

test("GC parses --prune and stays report-only by default", () => {
  expect(snapshotGcOptionsFromInput({ flags: {} })).toEqual({ prune: false });
  expect(snapshotGcOptionsFromInput({ flags: { prune: true } })).toEqual({ prune: true });
  expect(metaSnapshotsGcSpec.aliases).toContain("snapshots:gc");
  expect(metaSnapshotsGcSpec.bootstrap).toBe("provider");
});

test("GC renders empty, report and removal results while preserving the full machine schema", () => {
  const report: SnapshotGcReport = {
    providers: [],
    totalCount: 2,
    totalBytes: 2048,
    removedCount: 0,
    prune: false,
  };
  expect(renderSnapshotGcReport(report)).toBe(
    "2 orphaned snapshots (2 KiB). Run lando snapshots:gc --prune to remove them.",
  );
  expect(renderSnapshotGcReport({ ...report, totalCount: 0, totalBytes: 0 })).toBe(
    "No orphaned snapshots found.",
  );
  expect(renderSnapshotGcReport({ ...report, prune: true, removedCount: 2 })).toBe(
    "Removed 2 orphaned snapshots (2 KiB).",
  );
  expect(metaSnapshotsGcSpec.resultSchema).toBe(SnapshotGcReport);
});

test("GC reports an incomplete check when every provider is unavailable", () => {
  const output = renderSnapshotGcReport({
    providers: [{ provider: "idle", status: "unavailable", orphans: [] }],
    totalCount: 0,
    totalBytes: 0,
    removedCount: 0,
    prune: false,
  });
  expect(output).toContain("Snapshot image check incomplete");
  expect(output).toContain("idle");
  expect(output).not.toContain("No orphaned snapshots");
});

test("partial GC reports completed removals without attributing the full inventory size to them", async () => {
  const report: SnapshotGcReport = {
    providers: [
      {
        provider: "test",
        status: "failed",
        error: "image removal failed",
        orphans: [
          { provider: "test", id: "one", sizeBytes: 1024, createdAt: orphan.createdAt },
          { provider: "test", id: "two", sizeBytes: 2048, createdAt: orphan.createdAt },
        ],
      },
    ],
    totalCount: 2,
    totalBytes: 3072,
    removedCount: 1,
    prune: true,
  };
  const failure = await Effect.runPromise(Effect.flip(failOnFailedProvider(report)));
  for (const message of [renderSnapshotGcReport(report), failure.message]) {
    expect(message).toContain("Removed 1 of 2 orphaned snapshot images");
    expect(message).toContain("image removal failed");
    expect(message).not.toContain("3 KiB");
  }
});

test("doctor passes when no orphaned images exist", async () => {
  expect(await runDoctor([])).toMatchObject([
    { name: "orphaned-volume-snapshots", status: "pass", context: { count: "0", size: "0 B" } },
  ]);
});

test("doctor warns with a manual prune command when orphaned images exist", async () => {
  expect(await runDoctor([orphan])).toMatchObject([
    {
      name: "orphaned-volume-snapshots",
      status: "warn",
      context: { count: "1", size: "1 KiB" },
      solutions: [{ command: "lando snapshots:gc --prune" }],
    },
  ]);
});

test("doctor passes with a note when a provider is stopped", async () => {
  const checks = await runDoctor([orphan], false);
  expect(checks).toMatchObject([{ status: "pass", context: { count: "0" } }]);
  expect(checks[0]?.context.note).toContain("test");
});

test("GC fails with a tagged error when a provider could not be checked or cleaned", async () => {
  const report: SnapshotGcReport = {
    providers: [
      { provider: "broken", status: "failed", error: "image listing failed", orphans: [] },
      { provider: "test", status: "checked", orphans: [] },
    ],
    totalCount: 0,
    totalBytes: 0,
    removedCount: 0,
    prune: false,
  };
  const output = renderSnapshotGcReport(report);
  expect(output).toContain("Snapshot image check incomplete");
  expect(output).toContain("broken: image listing failed");
  expect(output).not.toContain("No orphaned snapshots");
  const result = await Effect.runPromise(Effect.result(failOnFailedProvider(report)));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "DataTransferError", operation: "snapshotGc" },
  });
  if (result._tag === "Failure") expect(result.failure.message).toContain("broken: image listing failed");
  const healthy = { ...report, providers: [{ provider: "test", status: "checked" as const, orphans: [] }] };
  expect(await Effect.runPromise(failOnFailedProvider(healthy))).toBe(healthy);
});
