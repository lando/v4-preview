import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { prepareSnapshotForget } from "@lando/data-mover/recovery-catalog";
import { AbsolutePath, planAppIdentity, snapshotHandle } from "@lando/sdk/schema";
import { PathsService, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { advanceCheckpointEntry, checkpointEntry } from "../src/checkpoint-store.ts";
import { recoveryJournal } from "../src/recovery-journal.ts";
import { type SnapshotSidecar, readSnapshot } from "../src/snapshot-catalog.ts";
import { run, store, withCatalog } from "./catalog-fixture.ts";
import {
  type CheckpointFixture,
  manifest,
  otherStore,
  withCheckpoints,
} from "./checkpoint-catalog-fixture.ts";

const managed = (f: CheckpointFixture, bound = false) => {
  const info = f.info();
  const native = {
    provider: "lando",
    format: "native",
    id: info.id,
    digest: info.digest,
    sizeBytes: info.sizeBytes,
    ...(bound && { engine: { fingerprint: "old-host-and-path", endpoint: "unix:///original" } }),
  } as const;
  return { ...info, native, label: "daily" };
};

test.each(["unbound", "old fingerprint"])(
  "forget releases only the selected %s record without a runtime",
  (binding) =>
    withCatalog(async (f) => {
      const info = managed(f, binding === "old fingerprint");
      const siblings = [
        { ...info, store: otherStore },
        { ...info, id: "sibling", native: { ...info.native, id: "sibling" } },
        { ...info, owner: planAppIdentity({ root: AbsolutePath.make(join(f.root, "another")) }) },
      ];
      f.artifacts.set(info.id, info.native);
      for (const item of [info, ...siblings]) await f.put(item);
      // Deliberately provide neither a provider nor a registry, even with the exact image present.
      await run(
        Effect.gen(function* () {
          const preview = yield* prepareSnapshotForget(f.owner, store.store, info.id);
          expect(preview.info).toEqual({
            id: info.id,
            store: store.store,
            app: store.app,
            ownerKey: f.owner.ownerKey,
            digest: info.digest,
          });
          expect(yield* readSnapshot(f, snapshotHandle(info))).toEqual(info);
          yield* preview.forget;
          expect(yield* readSnapshot(f, snapshotHandle(info))).toBeUndefined();
          for (const sibling of siblings)
            expect(yield* readSnapshot(f, snapshotHandle(sibling))).toEqual(sibling);
          expect(f.artifacts.get(info.id)).toEqual(info.native);
          expect(f.removals).toEqual([]);
        }).pipe(
          Effect.provideService(PathsService, f.paths),
          Effect.provideService(StateStore, f.stateStore),
        ),
      );
    }),
);

test("forget requires the exact owner, data root, store and ID, never a label", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const info = managed(f);
      yield* Effect.promise(() => f.put(info));
      const other = AbsolutePath.make(join(f.root, "other"));
      for (const preview of [
        prepareSnapshotForget({ ...f.owner, appRoot: other }, store.store, info.id),
        prepareSnapshotForget({ ...f.owner, dataRoot: other }, store.store, info.id),
        prepareSnapshotForget(f.owner, otherStore.store, info.id),
        prepareSnapshotForget(f.owner, store.store, info.label),
      ]) {
        expect(yield* preview.pipe(Effect.flip)).toMatchObject({ operation: "forget-snapshot" });
      }
      expect(yield* readSnapshot(f, snapshotHandle(info))).toEqual(info);
    }),
  ));

test("forget refuses foreign, global and inconsistent native references", () =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const info = managed(f);
      const invalid: SnapshotSidecar[] = [
        f.info(),
        { ...info, native: { ...info.native, provider: "external" } },
        { ...info, store: { ...store, scope: "global" } },
        { ...info, native: { ...info.native, id: "different" } },
        { ...info, format: "tar" },
        { ...info, digest: "sha256:different" },
        { ...info, sizeBytes: info.sizeBytes + 1 },
      ];
      for (const record of invalid) {
        yield* Effect.promise(() => f.put(record));
        expect(yield* prepareSnapshotForget(f.owner, store.store, info.id).pipe(Effect.flip)).toMatchObject({
          operation: "forget-snapshot",
        });
        expect(yield* readSnapshot(f, snapshotHandle(record))).toEqual(record);
      }
    }),
  ));

test.each(["pin", "removal proof", "manifest", "retirement", "GC hold"] as const)(
  "a %s vetoes forget both before preview and after approval",
  (protection) =>
    withCheckpoints((f) =>
      Effect.gen(function* () {
        const info = managed(f, true);
        const handle = snapshotHandle(info);
        yield* Effect.promise(() => f.put(info));
        const prepare = prepareSnapshotForget(f.owner, store.store, info.id);
        const { forget } = yield* prepare;
        let protectedInfo: SnapshotSidecar = info;
        if (protection === "GC hold") {
          const journal = yield* recoveryJournal(f, f.owner.ownerKey);
          yield* journal.remember(
            {
              root: f.owner.appRoot,
              dataRoot: AbsolutePath.make(f.paths.roots.userDataRoot),
              snapshots: [handle],
              checkpoints: [],
            },
            null,
          );
        } else if (protection === "manifest" || protection === "retirement") {
          // A managed retirement can outlive the sidecar's last pin.
          const record = yield* manifest(handle);
          const { bucket } = yield* checkpointEntry(f, record, protection);
          yield* advanceCheckpointEntry(bucket, protection === "manifest" ? "publish" : "remember", record);
        } else {
          protectedInfo =
            protection === "pin"
              ? { ...info, checkpointRefs: [randomUUID()] }
              : { ...info, nativeRemovalProof: "a".repeat(64) };
          yield* Effect.promise(() => f.put(protectedInfo));
        }
        expect(yield* forget.pipe(Effect.flip)).toMatchObject({ operation: "forget-snapshot" });
        expect(yield* prepare.pipe(Effect.flip)).toMatchObject({ operation: "forget-snapshot" });
        expect(yield* readSnapshot(f, handle)).toEqual(protectedInfo);
      }),
    ),
);

test.each(["member lock", "sidecar write"])("a replacement at the %s cannot inherit consent", (stage) =>
  withCheckpoints((f) =>
    Effect.gen(function* () {
      const info = managed(f);
      const replacement = { ...info, label: "replacement" };
      yield* Effect.promise(() => f.put(info));
      let approved = false;
      const state: StateStoreShape = {
        ...f.stateStore,
        open: (spec) =>
          f.stateStore.open(spec).pipe(
            Effect.map((bucket) => ({
              ...bucket,
              mutate: (update) =>
                stage === "sidecar write" && spec.key === `${info.id}.json`
                  ? Effect.promise(() => f.put(replacement)).pipe(Effect.andThen(bucket.mutate(update)))
                  : bucket.mutate(update),
            })),
          ),
        withLock: (key, body, options) =>
          f.stateStore.withLock(
            key,
            Effect.promise(async () => {
              if (approved && stage === "member lock" && !options?.mode) await f.put(replacement);
            }).pipe(Effect.andThen(body)),
            options,
          ),
      };
      const { forget } = yield* prepareSnapshotForget(f.owner, store.store, info.id).pipe(
        Effect.provideService(StateStore, state),
      );
      approved = true;
      expect(yield* forget.pipe(Effect.provideService(StateStore, state), Effect.flip)).toMatchObject({
        operation: "forget-snapshot",
      });
      expect(yield* readSnapshot(f, snapshotHandle(info))).toEqual(replacement);
    }),
  ),
);
