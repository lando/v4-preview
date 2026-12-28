import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StateStoreError } from "@lando/sdk/errors";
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

test.each(["unsupported", "absent", "write failed"])(
  "legacy deletion retains catalog protection: %s",
  (scenario) =>
    withCatalog(async (f) => {
      const info = { ...f.info(native.id), native, digest: native.digest };
      await f.put(info);
      const provider = f.provider({
        id: native.provider,
        ...(scenario === "unsupported"
          ? {}
          : {
              inspectVolumeSnapshot: () =>
                Effect.succeed({
                  engine,
                  status: scenario === "absent" ? ("absent" as const) : ("present" as const),
                }),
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
      expect(f.removals).toEqual([]);
      expect(await run(f.mover().listSnapshots({}))).toEqual([info]);
    }),
);
