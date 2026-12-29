import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { listCheckpoints, publishCheckpoint } from "@lando/data-mover/checkpoints";
import { prepareConfirmedRecovery, recoveryInventory } from "@lando/data-mover/recovery-catalog";
import { AbsolutePath, planAppIdentity } from "@lando/sdk/schema";
import { DataMover, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { store } from "./catalog-fixture.ts";
import {
  archivedCheckpoint,
  manifest,
  nativeSnapshot,
  withCheckpoints,
} from "./checkpoint-catalog-fixture.ts";

test("a folder that returns while opening the confirmed sidecar stops archive removal", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const { archive, info, approval } = yield* archivedCheckpoint(f);
      let missing = true;
      const state: StateStoreShape = {
        ...f.stateStore,
        open: (spec) =>
          f.stateStore.open(spec).pipe(
            Effect.map((bucket) =>
              spec.key === `${info.id}.json`
                ? {
                    ...bucket,
                    mutate: (write) =>
                      bucket.mutate((current) => {
                        missing = false;
                        return write(current);
                      }),
                  }
                : bucket,
            ),
          ),
      };
      const result = yield* prepareConfirmedRecovery(
        f.owner.appRoot,
        approval,
        Effect.sync(() => missing),
      ).pipe(
        Effect.flatMap(({ remove }) => remove),
        Effect.provideService(StateStore, state),
        Effect.result,
      );
      expect(result._tag).toBe("Failure");
      expect(yield* Effect.promise(() => Bun.file(archive).text())).toBe("payload");
      expect(yield* (yield* DataMover).pruneSnapshots({ keepLatest: 0 })).toEqual([]);
    }),
  ));

test.each(["archive", "sidecar", "folder"])(
  "rechecks the confirmed %s after taking the member lock and before releasing pins",
  (change) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const { archive, info, checkpoint, approval } = yield* archivedCheckpoint(f);
        let missing = true;
        const state: StateStoreShape = {
          ...f.stateStore,
          withLock: (key, effect, options) =>
            f.stateStore.withLock(
              key,
              Effect.promise(async () => {
                if (change === "archive") await writeFile(archive, "replacement");
                if (change === "sidecar") await f.put({ ...info, label: "replacement" });
                if (change === "folder") missing = false;
              }).pipe(Effect.andThen(effect)),
              options,
            ),
        };
        const failure = yield* prepareConfirmedRecovery(
          f.owner.appRoot,
          approval,
          Effect.sync(() => missing),
        ).pipe(
          Effect.flatMap(({ remove }) => remove),
          Effect.provideService(StateStore, state),
          Effect.flip,
        );
        expect(failure).toMatchObject({ operation: "purge-recovery" });
        expect(yield* listCheckpoints(f.owner)).toEqual([checkpoint]);
        expect(yield* Effect.promise(() => Bun.file(archive).text())).toBe(
          change === "archive" ? "replacement" : "payload",
        );
      }),
    ),
);

test.each(["archive", "sidecar", "journal"])(
  "a changed %s during retirement survives cleanup and leaves the removal pending",
  (change) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const { archive, info, checkpoint, approval } = yield* archivedCheckpoint(f);
        const retirement = join(f.paths.checkpointsDir, f.owner.ownerKey, "apps-gc.json");
        const replace = Effect.promise(async () => {
          if (change === "archive") await writeFile(archive, "replacement");
          if (change === "sidecar") await f.put({ ...info, label: "replacement" });
          if (change === "journal") {
            const bytes = await readFile(retirement, "utf8");
            await writeFile(retirement, bytes.replace('"manual"', '"pre-restore"'));
          }
        });
        const state: StateStoreShape = {
          ...f.stateStore,
          open: (spec) =>
            f.stateStore.open(spec).pipe(
              Effect.map((bucket) =>
                spec.key === `${checkpoint.id}.json`
                  ? {
                      ...bucket,
                      transition: (step) => bucket.transition(step).pipe(Effect.tap(() => replace)),
                    }
                  : bucket,
              ),
            ),
        };
        const result = yield* prepareConfirmedRecovery(f.owner.appRoot, approval, Effect.succeed(true)).pipe(
          Effect.flatMap(({ remove }) => remove),
          Effect.provideService(StateStore, state),
          Effect.result,
        );
        const remaining = (yield* recoveryInventory(f)).records[0];
        expect(remaining?.retirements).toMatchObject([
          { id: checkpoint.id, recoveryReason: change === "journal" ? "pre-restore" : "manual" },
        ]);
        expect(yield* Effect.promise(() => Bun.file(archive).text())).toBe(
          change === "archive" ? "replacement" : "payload",
        );
        if (change === "sidecar") expect(remaining?.snapshots).toMatchObject([{ label: "replacement" }]);
        expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "DataTransferError" } });
      }),
    ),
);

test("a misfiled or linked catalog cannot claim a root or hide another owner's pending removal", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const handle = yield* nativeSnapshot;
      const checkpoint = yield* manifest(handle);
      yield* publishCheckpoint(checkpoint);
      const directory = join(f.paths.checkpointsDir, f.owner.ownerKey);
      const other = planAppIdentity({ root: AbsolutePath.make(join(f.root, "other")) });
      const linked = planAppIdentity({ root: AbsolutePath.make(join(f.root, "link")) });
      const mover = yield* DataMover;
      yield* Effect.promise(async () => {
        await rename(
          join(directory, `${checkpoint.id}.json`),
          join(directory, `${checkpoint.id}.removing.json`),
        );
        await mkdir(join(f.paths.checkpointsDir, other.ownerKey));
        await writeFile(
          join(f.paths.checkpointsDir, other.ownerKey, `${checkpoint.id}.json`),
          await readFile(join(directory, `${checkpoint.id}.removing.json`)),
        );
        await symlink(directory, join(f.paths.checkpointsDir, linked.ownerKey), "junction");
      });
      const inventory = yield* recoveryInventory(f);
      expect(inventory.unreadable).toHaveLength(2);
      expect(inventory.records).toMatchObject([
        { root: f.owner.appRoot, manifests: [], retirements: [checkpoint] },
      ]);
      expect(yield* mover.listSnapshots({ ownerKey: f.owner.ownerKey })).toHaveLength(1);
    }),
  ));

test("a foreign installation or an unreadable sidecar blocks approval for that owner", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const info = f.info();
      yield* Effect.promise(() =>
        f.put({ ...info, owner: { ...info.owner, dataRoot: AbsolutePath.make(join(f.root, "other")) } }),
      );
      const foreign = yield* recoveryInventory(f);
      expect(foreign.records).toEqual([]);
      expect(foreign.unreadable).toHaveLength(1);
      yield* Effect.promise(async () => {
        await f.put(info);
        await writeFile(
          join(f.paths.ownerSnapshotsDir(f.owner.ownerKey), store.store, `${randomUUID()}.json`),
          "{",
        );
      });
      const corrupt = yield* recoveryInventory(f);
      expect(corrupt.records).toEqual([]);
      expect(corrupt.unreadable).toHaveLength(1);
      expect(f.removals).toEqual([]);
    }),
  ));
