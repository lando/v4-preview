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

const engine = { endpoint: "/run/managed.sock", fingerprint: "recording-engine" };
const native = {
  provider: "lando",
  id: "saved",
  digest: `sha256:${"a".repeat(64)}`,
  sizeBytes: 7,
  format: "native",
} as const;

test.each(["legacy", "capture"])(
  "a %s snapshot retains its recording engine across interrupted removal",
  (source) =>
    withCatalog(async (f) => {
      const removals: VolumeSnapshotRef[] = [];
      let present = true;
      const provider = f.provider({
        id: native.provider,
        snapshotVolume: ({ snapshotId }) =>
          Effect.succeed({ ...native, id: snapshotId ?? native.id, engine }),
        inspectVolumeSnapshot: () =>
          Effect.sync(() => ({ engine, status: present ? ("present" as const) : ("absent" as const) })),
        removeVolumeSnapshot: (ref) =>
          Effect.gen(function* () {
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
      const legacy = {
        ...f.info(native.id),
        native,
        digest: native.digest,
        label: "keep",
        sourceVolumeGeneration: "original",
      };
      if (source === "legacy") {
        await f.put(legacy);
        const path = join(f.paths.ownerSnapshotsDir(f.owner.ownerKey), store.store, `${legacy.id}.json`);
        await writeFile(path, JSON.stringify({ version: 4, data: Schema.encodeSync(SnapshotInfo)(legacy) }));
      }
      const handle =
        source === "legacy"
          ? snapshotHandle(legacy)
          : await runScoped(mover.snapshot(store, { volumeSnapshot: "native", label: "keep" }));
      const before = await run(mover.resolveSnapshot(handle.id, {}));
      expect(before.native?.engine).toEqual(source === "capture" ? engine : undefined);
      const exit = await Effect.runPromiseExit(mover.removeSnapshot(handle));
      expect(Exit.hasInterrupts(exit)).toBe(true);
      const expected = { ...native, id: handle.id, engine };
      expect(removals).toEqual([expected]);
      expect(await run(mover.resolveSnapshot(handle.id, {}))).toEqual({ ...before, native: expected });
      const path = join(f.paths.ownerSnapshotsDir(handle.ownerKey), store.store, `${handle.id}.json`);
      const sidecar: unknown = JSON.parse(await readFile(path, "utf8"));
      expect(sidecar).not.toMatchObject({ version: 4 });
      expect(sidecar).toMatchObject({
        version: SNAPSHOT_INFO_VERSION,
        data: { native: expected },
      });

      await run(mover.removeSnapshot(handle));
      expect(removals).toEqual([expected, expected]);
      expect(await run(mover.listSnapshots({}))).toEqual([]);
    }),
);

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

const unavailable = (operation: string) =>
  new ProviderUnavailableError({
    providerId: native.provider,
    operation,
    message: "The recording runtime is stopped.",
    remediation: "Start the recording runtime.",
  });

test("legacy removal starts the stopped recording provider once and persists its binding before deletion", () =>
  withCatalog(async (f) => {
    const info = { ...f.info(native.id), native, digest: native.digest };
    await f.put(info);
    let preparations = 0;
    const ensureReady = Effect.sync(() => {
      preparations++;
    });
    const provider = f.provider({
      id: native.provider,
      ensureReady,
      inspectVolumeSnapshot: () =>
        preparations === 0
          ? Effect.fail(unavailable("inspectVolumeSnapshot"))
          : Effect.succeed({ engine, status: "present" as const }),
      removeVolumeSnapshot: (ref, options) =>
        Effect.gen(function* () {
          if (options?.startRuntime !== false) yield* ensureReady;
          const saved = yield* f.mover().resolveSnapshot(info.id, {}).pipe(Effect.orDie);
          expect(saved.native).toEqual({ ...native, engine });
          yield* f.recording.removeVolumeSnapshot(ref);
        }),
    });
    const registry = makeTestRuntimeProviderRegistry({
      base: f.registry,
      select: () => Effect.succeed(provider),
    });
    const mover = f.mover(f.recording, f.stateStore, registry);

    await run(mover.removeSnapshot(snapshotHandle(info)));

    expect(preparations).toBe(1);
    expect(f.removals).toEqual([info.id]);
    expect(await run(mover.listSnapshots({}))).toEqual([]);
  }));

test.each(["unsupported", "startup failed", "unknown", "absent", "write failed"])(
  "legacy deletion retains catalog protection: %s",
  (scenario) =>
    withCatalog(async (f) => {
      const info = { ...f.info(native.id), native, digest: native.digest };
      await f.put(info);
      let inspected = false;
      const provider = f.provider({
        id: native.provider,
        ensureReady: scenario === "startup failed" ? Effect.fail(unavailable("ensureReady")) : Effect.void,
        ...(scenario === "unsupported"
          ? {}
          : {
              inspectVolumeSnapshot: () => {
                inspected = true;
                if (scenario === "unknown") return Effect.fail(unavailable("inspectVolumeSnapshot"));
                return Effect.succeed({
                  engine,
                  status: scenario === "absent" ? ("absent" as const) : ("present" as const),
                });
              },
            }),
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
                    set: () =>
                      Effect.fail(
                        new StateStoreError({ reason: "io", operation: "set", remediation: "Retry." }),
                      ),
                  })),
                ),
            })
          : f.stateStore;
      const result = await run(
        f.mover(provider, storage, registry).removeSnapshot(snapshotHandle(info)).pipe(Effect.result),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "DataTransferError" } });
      if (scenario === "absent")
        expect(result).toMatchObject({
          failure: { remediation: expect.stringContaining("snapshots:forget ID --store STORE --dry-run") },
        });
      expect(inspected).toBe(scenario !== "startup failed" && scenario !== "unsupported");
      expect(f.removals).toEqual([]);
      expect(await run(f.mover().listSnapshots({}))).toEqual([info]);
    }),
);
