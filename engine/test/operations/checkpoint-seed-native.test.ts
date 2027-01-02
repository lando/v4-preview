import { expect, test } from "bun:test";
import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IdleRuntimeGuard } from "@lando/container-runtime/runtime-provider";
import { snapshotArchivePath, snapshotPaths } from "@lando/data-mover/snapshot-paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { ProviderId, SNAPSHOT_INFO_VERSION, SnapshotInfo } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { seedBinding } from "../../src/operations/worktree-request.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { checkpointProvider, storeA, storeB } from "./checkpoint-plan-fixture.ts";
import { seedUntilBuild, worktree } from "./checkpoint-seed-fixture.ts";

const engine = { fingerprint: "recording", endpoint: "unix:///recording.sock" };
const unavailable = new ProviderUnavailableError({
  providerId: checkpointProvider,
  operation: "ensureReady",
  message: "The managed runtime failed to start.",
  remediation: "Check runtime setup.",
});

const seed = (
  app: Parameters<typeof seedUntilBuild>[0],
  checkpoint: string,
  provider: RuntimeProviderShape,
  target = worktree(app.applied),
) => seedUntilBuild({ ...app, provider }, { source: app.applied, target, checkpoint });

const bindSnapshots = (provider: RuntimeProviderShape, recorded = engine) => {
  const { snapshotVolume } = provider;
  Object.assign(provider, {
    snapshotVolume: (spec) => snapshotVolume(spec).pipe(Effect.map((ref) => ({ ...ref, engine: recorded }))),
    inspectVolumeSnapshot: () => Effect.succeed({ status: "present", engine: recorded }),
  } satisfies Partial<RuntimeProviderShape>);
};

test.each(["inspect", "list"] as const)(
  "a native seed prepares the cold target once before %s and reuses it for both members and build",
  (probe) =>
    withApp(async (app) => {
      if (probe === "inspect") bindSnapshots(app.provider);
      const checkpoint = await app.capture();
      const calls: string[] = [];
      const { listVolumeSnapshots } = app.provider;
      if (!listVolumeSnapshots) throw new Error("Missing native snapshot inventory.");
      const provider: RuntimeProviderShape = {
        ...app.provider,
        ensureReady: Effect.sync(() => {
          calls.push("ready");
        }),
        listVolumeSnapshots: () => {
          calls.push("list");
          return listVolumeSnapshots();
        },
        ...(probe === "inspect" && {
          inspectVolumeSnapshot: (ref) => {
            calls.push(ref.id);
            return Effect.succeed({ status: "present" as const, engine });
          },
        }),
      };
      const { error, preparation } = await seed(app, checkpoint.id, provider);
      expect(error).toMatchObject({ cause: { operation: "fixture-build" } });
      expect(calls).toEqual([
        "ready",
        ...checkpoint.members.map(({ handle }) => (probe === "inspect" ? handle.id : "list")),
      ]);
      expect(preparation).toEqual(["provider", "build"]);
    }, "native"),
);

test.each(["provider", "engine"] as const)(
  "an engine-bound checkpoint does not start or inspect a different %s",
  (mismatch) =>
    withApp(async (app) => {
      bindSnapshots(app.provider);
      const checkpoint = await app.capture();
      expect((await app.snapshots())[0]?.native).toMatchObject({ provider: app.applied.provider, engine });
      const provider: RuntimeProviderShape = {
        ...app.provider,
        engineIdentity: mismatch === "engine" ? { ...engine, fingerprint: "other" } : engine,
        ensureReady: Effect.die("Must not start an unrelated engine."),
        inspectVolumeSnapshot: () => Effect.die("Must not probe an unrelated engine."),
      };
      const target =
        mismatch === "provider"
          ? { ...worktree(app.applied), provider: ProviderId.make("other") }
          : worktree(app.applied);
      const { error, preparation } = await seed(app, checkpoint.id, provider, target);
      expect(preparation).toEqual([]);
      expect(error).toMatchObject({ reason: "provider-mismatch" });
    }, "native"),
);

test.each([
  "running replacement",
  "running unverified",
  "idle replacement",
  "idle unverified",
  "idle match",
] as const)("native seed uses fresh marker evidence before inspection: %s", (scenario) =>
  withApp(async (app) => {
    const recorded = { ...engine, fingerprint: `podman-storage-v1:${"a".repeat(64)}` };
    const replacement = { ...recorded, fingerprint: `podman-storage-v1:${"b".repeat(64)}` };
    bindSnapshots(app.provider, recorded);
    const checkpoint = await app.capture();
    const initiallyIdle = scenario.startsWith("idle");
    let prepared = false;
    const inspected: string[] = [];
    const provider: RuntimeProviderShape = {
      ...app.provider,
      engineIdentity: recorded,
      getStatus: Effect.sync(() => ({ state: initiallyIdle && !prepared ? "idle" : "running" })),
      readEngineIdentity: Effect.sync(() => {
        if (scenario.endsWith("unverified") || (initiallyIdle && !prepared)) return undefined;
        return scenario === "idle match" ? recorded : replacement;
      }),
      ensureReady: Effect.gen(function* () {
        const guard = yield* IdleRuntimeGuard;
        if (guard === undefined) return yield* Effect.die("Native seed must guard idle startup.");
        yield* guard;
        prepared = true;
      }),
      inspectVolumeSnapshot: (ref) =>
        Effect.sync(() => {
          inspected.push(ref.id);
          return { status: "present" as const, engine: recorded };
        }),
    };

    const { error, preparation } = await seed(app, checkpoint.id, provider);

    if (scenario === "idle match") {
      expect(error).toMatchObject({ cause: { operation: "fixture-build" } });
      expect(inspected).toEqual(checkpoint.members.map(({ handle }) => handle.id));
      expect(preparation).toEqual(["provider", "build"]);
    } else {
      expect(error).toMatchObject(
        scenario.endsWith("unverified")
          ? { cause: { _tag: "ProviderUnavailableError", operation: "checkpoint-seed" } }
          : { _tag: "AppWorktreeError", reason: "provider-mismatch" },
      );
      expect(inspected).toEqual([]);
      expect(preparation).toEqual(initiallyIdle ? ["provider"] : []);
    }
  }, "native"),
);

test.each(["store-incompatible", "duplicate-target"] as const)(
  "a later %s is not masked by a cold engine that cannot start",
  (reason) =>
    withApp(async (app) => {
      const checkpoint = await app.capture();
      expect(checkpoint.members.map(({ store }) => store)).toEqual([storeA, storeB]);
      const target = worktree(app.applied, (name) =>
        reason === "duplicate-target" ? "shared" : `new-${name}`,
      );
      const { error, preparation } = await seed(
        app,
        checkpoint.id,
        { ...app.provider, ensureReady: Effect.fail(unavailable) },
        { ...target, stores: target.stores.slice(0, 1) },
      );
      expect(error).toMatchObject({ _tag: "AppWorktreeError", reason });
      expect(preparation).toEqual([]);
    }, "native"),
);

test.each(["pin", "provider", "engine", "missing inspector"] as const)(
  "a later native member blocks the first probe: %s",
  (fault) =>
    withApp(async (app) => {
      const checkpoint = await app.capture();
      const second = checkpoint.members[1];
      if (!second) throw new Error("Expected two checkpoint members.");
      const info = (await app.snapshots()).find(({ id }) => id === second.handle.id);
      if (!info?.native) throw new Error("Expected a native snapshot.");
      const { sidecar } = await Effect.runPromise(snapshotPaths(app.paths, second.handle));
      const data = Schema.encodeSync(SnapshotInfo)({
        ...info,
        ...(fault === "pin" && { checkpointRefs: [] }),
        native: {
          ...info.native,
          ...(fault === "provider" && { provider: "other" }),
          ...(fault === "engine" && { engine: { ...engine, fingerprint: "other" } }),
          ...(fault === "missing inspector" && { engine }),
        },
      });
      await writeFile(sidecar, JSON.stringify({ version: SNAPSHOT_INFO_VERSION, data }));
      const { error, preparation } = await seed(app, checkpoint.id, {
        ...app.provider,
        engineIdentity: engine,
        listVolumeSnapshots: () => Effect.die("Must not probe the first member."),
      });
      expect(preparation).toEqual([]);
      expect(error).toMatchObject(
        fault === "provider" || fault === "engine"
          ? { reason: "provider-mismatch" }
          : { cause: { _tag: "AppCheckpointRestoreError", reason: "member-integrity" } },
      );
    }, "native"),
);

test("seed admission rejects a retiring native checkpoint before starting the target", () =>
  withApp(async (app) => {
    const checkpoint = await app.capture();
    const path = join(app.paths.checkpointsDir, checkpoint.owner.ownerKey, checkpoint.id);
    await copyFile(`${path}.json`, `${path}.removing.json`);
    const { error, preparation } = await seed(app, checkpoint.id, app.provider);
    expect(error).toMatchObject({
      cause: { _tag: "AppCheckpointRestoreError", reason: "checkpoint-retired" },
    });
    expect(preparation).toEqual([]);
  }, "native"));

test("a cold engine that cannot start reports the provider failure without probing or building", () =>
  withApp(async (app) => {
    const checkpoint = await app.capture();
    const provider = {
      ...app.provider,
      ensureReady: Effect.fail(unavailable),
      listVolumeSnapshots: () => Effect.die("Must not query a failed runtime."),
    };
    const { error, preparation } = await seed(app, checkpoint.id, provider);
    expect(preparation).toEqual([]);
    expect(error).toMatchObject({ cause: unavailable, remediation: unavailable.remediation });
  }, "native"));

test.each([
  ["replacement", { ...engine, fingerprint: "other" }],
  ["missing endpoint", { ...engine, endpoint: "" }],
] as const)("a native seed refuses invalid engine evidence during inspection: %s", (_, observed) =>
  withApp(async (app) => {
    bindSnapshots(app.provider);
    const checkpoint = await app.capture();
    const provider = {
      ...app.provider,
      inspectVolumeSnapshot: () => Effect.succeed({ status: "present" as const, engine: observed }),
    };
    const { error, preparation } = await seed(app, checkpoint.id, provider);
    expect(preparation).toEqual(["provider"]);
    expect(error).toMatchObject({ cause: { _tag: "AppCheckpointRestoreError", reason: "member-integrity" } });
  }, "native"),
);

test("a bound member without an exact inspector cannot start the engine or fall back to listing", () =>
  withApp(async (app) => {
    bindSnapshots(app.provider);
    const checkpoint = await app.capture();
    const { inspectVolumeSnapshot: _, ...provider } = app.provider;
    const { error, preparation } = await seed(app, checkpoint.id, {
      ...provider,
      listVolumeSnapshots: () => Effect.die("A listing cannot prove engine identity."),
    });
    expect(preparation).toEqual([]);
    expect(error).toMatchObject({ cause: { _tag: "AppCheckpointRestoreError", reason: "member-integrity" } });
  }, "native"));

test("corrupt archive verification stays offline", () =>
  withApp(async (app) => {
    const checkpoint = await app.capture();
    const [member] = await app.snapshots();
    if (!member) throw new Error("Expected an archive.");
    await writeFile(await Effect.runPromise(snapshotArchivePath(app.paths, member)), "corrupt");
    const { error, preparation } = await seedUntilBuild(app, {
      source: app.applied,
      target: worktree(app.applied),
      checkpoint: checkpoint.id,
    });
    expect(preparation).toEqual([]);
    expect(error).toMatchObject({ cause: { _tag: "AppCheckpointRestoreError", reason: "member-integrity" } });
  }));

test("a changed source binding refuses a native seed before starting the target", () =>
  withApp(async (app) => {
    const { error, preparation } = await seedUntilBuild(app, {
      source: app.applied,
      sourceBinding: seedBinding({ ...app.applied, name: "original" }),
      target: worktree(app.applied),
      checkpoint: (await app.capture()).id,
    });
    expect(error).toMatchObject({ reason: "provision-changed" });
    expect(preparation).toEqual([]);
  }, "native"));
