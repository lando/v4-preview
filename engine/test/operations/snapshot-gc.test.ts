import { expect, test } from "bun:test";
import { DataTransferError, ProviderUnavailableError } from "@lando/sdk/errors";
import { ProviderId, type VolumeSnapshotArtifact } from "@lando/sdk/schema";
import { DataMover, RuntimeProvider, RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect, Option } from "effect";
import { snapshotGc } from "../../src/operations/snapshot-gc.ts";
import { emptySnapshots } from "./data-mover-support.ts";

const orphan: VolumeSnapshotArtifact = {
  ref: { provider: "test", id: "orphan", digest: "sha256:orphan", sizeBytes: 2048, format: "native" },
  createdAt: DateTime.makeUnsafe(0),
  labels: { "dev.lando.app": "app" },
};

test("reports providers unavailable when registry construction cannot reach their runtime", async () => {
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make("offline")]),
    select: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: "offline",
          operation: "capabilities",
          message: "Runtime is stopped.",
          remediation: "Install or start the `offline` provider and confirm it can perform `capabilities`.",
        }),
      ),
  });
  const report = await Effect.runPromise(
    snapshotGc().pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provideService(DataMover, {
        ...emptySnapshots,
        findOrphanedSnapshots: Effect.die("must not inspect offline runtime"),
      }),
    ),
  );
  expect(report.providers).toMatchObject([{ provider: "offline", status: "unavailable", orphans: [] }]);
});

test("reports a stopped native provider as unavailable without invoking data-plane or startup", async () => {
  const provider = {
    ...TestRuntimeProvider,
    getStatus: Effect.succeed({ state: "idle" as const }),
    ensureReady: Effect.die("must not start"),
  };
  const mover = { ...emptySnapshots, findOrphanedSnapshots: Effect.die("must not inspect stopped runtime") };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make("test")]),
    select: () => Effect.succeed(provider),
  });
  const report = await Effect.runPromise(
    snapshotGc({ prune: true }).pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provideService(DataMover, mover),
    ),
  );
  expect(report).toMatchObject({
    providers: [{ provider: "test", status: "unavailable", orphans: [] }],
    totalCount: 0,
    removedCount: 0,
  });
});

test.each([false, true])("reports orphan details and prunes only when requested (%s)", async (prune) => {
  const selected: string[] = [];
  const removed: string[] = [];
  const provider = { ...TestRuntimeProvider, ensureReady: Effect.die("must not start") };
  const mover = {
    ...emptySnapshots,
    findOrphanedSnapshots: Effect.gen(function* () {
      selected.push(
        Option.getOrElse(yield* Effect.serviceOption(RuntimeProvider), () => ({ id: "missing" })).id,
      );
      return [orphan];
    }),
    removeOrphanedSnapshot: (artifact: VolumeSnapshotArtifact) =>
      Effect.sync(() => {
        removed.push(artifact.ref.id);
      }),
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make("test")]),
    select: () => Effect.succeed(provider),
  });
  const report = await Effect.runPromise(
    snapshotGc({ prune }).pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provideService(DataMover, mover),
    ),
  );
  expect(selected).toEqual(["test"]);
  expect(report).toMatchObject({
    totalCount: 1,
    totalBytes: 2048,
    removedCount: prune ? 1 : 0,
    providers: [
      { status: "checked", orphans: [{ id: "orphan", provider: "test", app: "app", sizeBytes: 2048 }] },
    ],
  });
  expect(removed).toEqual(prune ? ["orphan"] : []);
});

test("does not issue a successful removal report when the orphan recheck refuses deletion", async () => {
  const refusal = new DataTransferError({
    operation: "removeOrphanedSnapshot",
    message: "Snapshot became indexed.",
    remediation: "Review the current orphan report.",
  });
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make("test")]),
  });
  const result = await Effect.runPromise(
    snapshotGc({ prune: true }).pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provideService(DataMover, {
        ...emptySnapshots,
        findOrphanedSnapshots: Effect.succeed([orphan]),
        removeOrphanedSnapshot: () => Effect.fail(refusal),
      }),
      Effect.result,
    ),
  );
  expect(result).toMatchObject({
    _tag: "Success",
    success: {
      removedCount: 0,
      providers: [{ status: "failed", error: "Snapshot became indexed.", orphans: [{ id: "orphan" }] }],
    },
  });
});

test("reports a failing provider without hiding another provider's orphans", async () => {
  const healthy = { ...TestRuntimeProvider, id: "healthy" };
  const broken = { ...TestRuntimeProvider, id: "broken" };
  const mover = {
    ...emptySnapshots,
    findOrphanedSnapshots: Effect.gen(function* () {
      const provider = yield* Effect.serviceOption(RuntimeProvider);
      if (Option.isSome(provider) && provider.value.id === "broken")
        return yield* Effect.fail(
          new DataTransferError({
            operation: "orphanedSnapshots",
            message: "image listing failed",
            remediation: "Retry.",
          }),
        );
      return [orphan];
    }),
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make("broken"), ProviderId.make("healthy")]),
    select: (target) => Effect.succeed(String(target) === "broken" ? broken : healthy),
  });
  const report = await Effect.runPromise(
    snapshotGc().pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provideService(DataMover, mover),
    ),
  );
  expect(report.providers).toMatchObject([
    { provider: "broken", status: "failed", error: "image listing failed", orphans: [] },
    { provider: "healthy", status: "checked", orphans: [{ id: "orphan" }] },
  ]);
  expect(report.totalCount).toBe(1);
});

test("reports failed removal without counting it when the runtime stops after recheck", async () => {
  // Given a successful discovery followed by a data-plane failure after the removal recheck.
  const failure = new DataTransferError({
    operation: "orphanedSnapshots",
    message: "Provider snapshot reconciliation failed.",
    remediation: "Check provider health with lando doctor and retry.",
    cause: new ProviderUnavailableError({
      providerId: "test",
      operation: "removeVolumeSnapshot",
      message: "Runtime stopped after recheck.",
      remediation: "Install or start the `test` provider and confirm it can perform `removeVolumeSnapshot`.",
    }),
  });
  const mover = {
    ...emptySnapshots,
    findOrphanedSnapshots: Effect.succeed([orphan]),
    removeOrphanedSnapshot: () => Effect.fail(failure),
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make("test")]),
  });
  // When the engine prunes through its DataMover boundary.
  const report = await Effect.runPromise(
    snapshotGc({ prune: true }).pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
      Effect.provideService(DataMover, mover),
    ),
  );
  // Then the failed deletion remains in the report without a successful removal receipt.
  expect(report).toMatchObject({
    removedCount: 0,
    providers: [{ provider: "test", status: "failed", error: failure.message, orphans: [{ id: "orphan" }] }],
  });
});
