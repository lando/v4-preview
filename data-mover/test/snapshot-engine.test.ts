import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProviderUnavailableError, StateStoreError, VolumeOperationError } from "@lando/sdk/errors";
import {
  SNAPSHOT_INFO_VERSION,
  SnapshotInfo,
  type VolumeSnapshotRef,
  snapshotHandle,
} from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Exit, Schema } from "effect";
import { run, runScoped, store, withCatalog } from "./catalog-fixture.ts";

const engine = { endpoint: "/run/managed.sock", fingerprint: `podman-storage-v1:${"a".repeat(64)}` };
const native = {
  provider: "lando",
  id: "saved",
  digest: `sha256:${"a".repeat(64)}`,
  sizeBytes: 7,
  format: "native",
} as const;
const external = { ...native, provider: "A" };
const externalEngine = { ...engine, fingerprint: "third-party-storage" };

const unavailable = (operation: string) =>
  new ProviderUnavailableError({
    providerId: external.provider,
    operation,
    message: "The recording runtime is stopped.",
    remediation: "Start the recording runtime.",
  });

test("a bound snapshot retains its recording engine across interrupted removal", () =>
  withCatalog(async (f) => {
    const removals: VolumeSnapshotRef[] = [];
    let present = true;
    let current = engine;
    const provider = f.provider({
      id: native.provider,
      snapshotVolume: ({ snapshotId }) => Effect.succeed({ ...native, id: snapshotId ?? native.id, engine }),
      removeVolumeSnapshot: (ref) =>
        Effect.gen(function* () {
          if (ref.engine?.fingerprint !== current.fingerprint)
            return yield* new VolumeOperationError({
              providerId: native.provider,
              operation: "removeVolumeSnapshot",
              message: "Different engine.",
              remediation: "Reconnect the original engine.",
            });
          removals.push(ref);
          if (present) {
            present = false;
            return yield* Effect.interrupt;
          }
        }),
    });
    const registry = makeTestRuntimeProviderRegistry({
      base: f.registry,
      select: () => Effect.succeed(provider),
    });
    const mover = f.mover(provider, f.stateStore, registry);
    const handle = await runScoped(mover.snapshot(store, { volumeSnapshot: "native", label: "keep" }));
    const before = await run(mover.resolveSnapshot(handle.id, {}));
    expect(before.native?.engine).toEqual(engine);
    const exit = await Effect.runPromiseExit(mover.removeSnapshot(handle));
    expect(Exit.hasInterrupts(exit)).toBe(true);
    const expected = { ...native, id: handle.id, engine };
    expect(removals).toEqual([expected]);
    expect(await run(mover.resolveSnapshot(handle.id, {}))).toEqual({ ...before, native: expected });
    const path = join(f.paths.ownerSnapshotsDir(handle.ownerKey), store.store, `${handle.id}.json`);
    const sidecar: unknown = JSON.parse(await readFile(path, "utf8"));
    expect(sidecar).toMatchObject({
      version: SNAPSHOT_INFO_VERSION,
      data: { native: expected },
    });

    current = { ...engine, fingerprint: `podman-storage-v1:${"b".repeat(64)}` };
    expect(await run(mover.removeSnapshot(handle).pipe(Effect.flip))).toMatchObject({
      operation: "removeVolumeSnapshot",
    });
    expect(removals).toEqual([expected]);
    expect(await run(mover.listSnapshots({}))).toEqual([before]);
    current = { ...engine, endpoint: "/run/reconnected.sock" };
    await run(mover.removeSnapshot(handle));
    expect(removals).toEqual([expected, expected]);
    expect(await run(mover.listSnapshots({}))).toEqual([]);
  }));

test("refused removal keeps the recorded engine and surfaces the provider's recovery instructions", () =>
  withCatalog(async (f) => {
    const info = { ...f.info(native.id), native: { ...native, engine }, digest: native.digest };
    await f.put(info);
    const refusal = new VolumeOperationError({
      providerId: native.provider,
      operation: "removeVolumeSnapshot",
      message: "Different engine.",
      remediation: "Check the recording host.",
    });
    const provider = f.provider({ id: native.provider, removeVolumeSnapshot: () => Effect.fail(refusal) });
    const registry = makeTestRuntimeProviderRegistry({
      base: f.registry,
      select: () => Effect.succeed(provider),
    });
    const mover = f.mover(provider, f.stateStore, registry);

    const result = await run(mover.removeSnapshot(snapshotHandle(info)).pipe(Effect.result));

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "DataTransferError",
        cause: refusal,
        remediation: expect.stringContaining(refusal.remediation),
      },
    });
    expect(await run(mover.listSnapshots({}))).toEqual([info]);
  }));

test.each(["unbound", "pre-marker", "no inspector", "absent"] as const)(
  "legacy managed removal refuses without probing or starting the current engine: %s",
  (scenario) =>
    withCatalog(async (f) => {
      const ref =
        scenario === "pre-marker"
          ? { ...native, engine: { ...engine, fingerprint: "c".repeat(64) } }
          : native;
      const info = { ...f.info(native.id), native: ref, digest: native.digest };
      await f.put(info);
      if (scenario !== "absent") f.artifacts.set(native.id, { ...native, engine });
      f.artifacts.set("orphan", { ...native, id: "orphan", engine });
      const path = join(f.paths.ownerSnapshotsDir(f.owner.ownerKey), store.store, `${info.id}.json`);
      await writeFile(path, JSON.stringify({ version: 4, data: Schema.encodeSync(SnapshotInfo)(info) }));
      let preparations = 0;
      let inspections = 0;
      const ensureReady = Effect.sync(() => {
        preparations++;
      });
      const provider = f.provider({
        id: native.provider,
        ensureReady,
        ...(scenario === "no inspector"
          ? {}
          : {
              inspectVolumeSnapshot: () =>
                Effect.sync(() => {
                  inspections++;
                  return {
                    engine,
                    status: scenario === "absent" ? ("absent" as const) : ("present" as const),
                  };
                }),
            }),
        removeVolumeSnapshot: (ref, options) =>
          Effect.gen(function* () {
            if (options?.startRuntime !== false) yield* ensureReady;
            yield* f.recording.removeVolumeSnapshot(ref);
          }),
      });
      const registry = makeTestRuntimeProviderRegistry({
        base: f.registry,
        select: () => Effect.succeed(provider),
      });
      const mover = f.mover(provider, f.stateStore, registry);

      const result = await run(mover.removeSnapshot(snapshotHandle(info)).pipe(Effect.result));

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          operation: "removeVolumeSnapshot",
          remediation: expect.stringContaining("Keep the snapshot and its catalog entry"),
        },
      });
      expect(result).toMatchObject({
        failure: { remediation: expect.stringContaining("snapshots:forget ID --store STORE --dry-run") },
      });
      expect(preparations).toBe(0);
      expect(inspections).toBe(0);
      expect(f.removals).toEqual([]);
      expect(await run(mover.pruneSnapshots({ keepLatest: 0 }))).toEqual([]);
      expect(await run(mover.listSnapshots({}))).toEqual([info]);
      expect((await run(mover.findOrphanedSnapshots)).map(({ ref }) => ref.id)).toEqual(["orphan"]);
    }),
);

test("third-party removal starts the stopped provider once and persists its binding across interruption", () =>
  withCatalog(async (f) => {
    const info = {
      ...f.info(external.id),
      native: external,
      digest: external.digest,
      label: "keep",
      sourceVolumeGeneration: "original",
    };
    const handle = snapshotHandle(info);
    await f.put(info);
    const path = join(f.paths.ownerSnapshotsDir(f.owner.ownerKey), store.store, `${info.id}.json`);
    await writeFile(path, JSON.stringify({ version: 4, data: Schema.encodeSync(SnapshotInfo)(info) }));
    let preparations = 0;
    let present = true;
    const ensureReady = Effect.sync(() => {
      preparations++;
    });
    const bound = { ...external, engine: externalEngine };
    const provider = f.provider({
      id: external.provider,
      ensureReady,
      inspectVolumeSnapshot: () =>
        preparations === 0
          ? Effect.fail(unavailable("inspectVolumeSnapshot"))
          : Effect.succeed({ engine: externalEngine, status: "present" as const }),
      removeVolumeSnapshot: (ref, options) =>
        Effect.gen(function* () {
          if (options?.startRuntime !== false) yield* ensureReady;
          const saved = yield* f.mover().resolveSnapshot(info.id, {}).pipe(Effect.orDie);
          expect(saved.native).toEqual(bound);
          expect(ref).toEqual(bound);
          yield* f.recording.removeVolumeSnapshot(ref);
          if (present) {
            present = false;
            return yield* Effect.interrupt;
          }
        }),
    });
    const registry = makeTestRuntimeProviderRegistry({
      base: f.registry,
      select: () => Effect.succeed(provider),
    });
    const mover = f.mover(provider, f.stateStore, registry);

    expect(Exit.hasInterrupts(await Effect.runPromiseExit(mover.removeSnapshot(handle)))).toBe(true);

    expect(preparations).toBe(1);
    expect(f.removals).toEqual([info.id]);
    expect(await run(mover.resolveSnapshot(info.id, {}))).toEqual({ ...info, native: bound });
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      version: SNAPSHOT_INFO_VERSION,
      data: { native: bound },
    });
    await run(mover.removeSnapshot(handle));
    expect(f.removals).toEqual([info.id, info.id]);
    expect(await run(mover.listSnapshots({}))).toEqual([]);
  }));

test.each(["startup failed", "unknown", "absent", "write failed"] as const)(
  "unbound third-party deletion retains catalog protection: %s",
  (scenario) =>
    withCatalog(async (f) => {
      const info = { ...f.info(external.id), native: external, digest: external.digest };
      await f.put(info);
      let inspected = false;
      const provider = f.provider({
        id: external.provider,
        ensureReady: scenario === "startup failed" ? Effect.fail(unavailable("ensureReady")) : Effect.void,
        inspectVolumeSnapshot: () => {
          inspected = true;
          if (scenario === "unknown") return Effect.fail(unavailable("inspectVolumeSnapshot"));
          return Effect.succeed({
            engine: externalEngine,
            status: scenario === "absent" ? ("absent" as const) : ("present" as const),
          });
        },
      });
      const registry = makeTestRuntimeProviderRegistry({
        base: f.registry,
        select: () => Effect.succeed(provider),
      });
      const storage =
        scenario === "write failed"
          ? StateStore.of({
              ...f.stateStore,
              open: (spec) =>
                f.stateStore.open(spec).pipe(
                  Effect.map((bucket) => ({
                    ...bucket,
                    mutate: () =>
                      Effect.fail(
                        new StateStoreError({ reason: "io", operation: "mutate", remediation: "Retry." }),
                      ),
                  })),
                ),
            })
          : f.stateStore;
      const result = await run(
        f.mover(provider, storage, registry).removeSnapshot(snapshotHandle(info)).pipe(Effect.result),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "DataTransferError" } });
      if (scenario === "write failed")
        expect(result).toMatchObject({ failure: { operation: "bind-snapshot" } });
      expect(inspected).toBe(scenario !== "startup failed");
      expect(f.removals).toEqual([]);
      expect(await run(f.mover().listSnapshots({}))).toEqual([info]);
    }),
);
