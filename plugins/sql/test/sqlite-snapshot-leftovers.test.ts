import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeSnapshotLeftovers } from "@lando/data-mover/snapshot-captures";
import { sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { makeLandoPaths } from "@lando/paths";
import { SqlRecoveryUnavailableError, StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, planAppIdentity } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape } from "@lando/sdk/services";
import * as DiskStateStore from "@lando/state-store/service";
import { Deferred, Effect, Fiber } from "effect";
import { persistSqliteSnapshot } from "../src/sqlite-snapshot.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), "sqlite-leftovers-"));
  roots.push(root);
  const paths = makeLandoPaths({ userDataRoot: join(root, "data"), env: {} });
  const stateStore = await Effect.runPromise(StateStore.pipe(Effect.provide(DiskStateStore.layer)));
  const { ownerKey } = planAppIdentity({ root: AbsolutePath.make(root) });
  const payload = join(root, "site.sqlite");
  await writeFile(payload, "SQLite format 3\0private data");
  const directory = join(paths.ownerSnapshotsDir(ownerKey), sqliteSnapshotStore("site.sqlite"));
  const persist = (store: StateStoreShape) =>
    persistSqliteSnapshot(
      { paths, stateStore: store },
      { id: "app", name: "app", root, services: {} },
      { kind: "file", family: "sqlite", name: "appserver", type: "php", path: "site.sqlite" },
      payload,
      "3.45.0",
      {},
    );
  return {
    stateStore,
    persist,
    purge: removeSnapshotLeftovers({ paths, stateStore }, ownerKey),
    files: () => readdir(directory),
  };
};

test("a purge waits for a SQLite snapshot that is not cataloged yet", async () => {
  const f = await setup();
  await Effect.runPromise(
    Effect.gen(function* () {
      const packed = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const open: StateStoreShape["open"] = (spec) =>
        Deferred.succeed(packed, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.andThen(f.stateStore.open(spec)),
        );
      const capture = yield* Effect.forkChild(f.persist({ ...f.stateStore, open }));
      yield* Deferred.await(packed);
      const purge = yield* Effect.forkChild(f.purge);
      yield* Effect.sleep("100 millis");
      yield* Deferred.succeed(finish, undefined);
      const { id } = yield* Fiber.join(capture);
      yield* Fiber.join(purge);
      expect((yield* Effect.promise(f.files)).sort()).toEqual([`${id}.json`, `${id}.tar`]);
    }),
  );
});

test("a purge deletes a SQLite recovery file that was never cataloged", async () => {
  const f = await setup();
  const open: StateStoreShape["open"] = () =>
    Effect.fail(new StateStoreError({ reason: "io", operation: "open", remediation: "Injected." }));
  const error = await Effect.runPromise(f.persist({ ...f.stateStore, open }).pipe(Effect.flip));
  if (!(error instanceof SqlRecoveryUnavailableError) || error.recoveryFile === undefined)
    throw new Error("Expected a retained recovery file");
  expect(await Bun.file(error.recoveryFile).exists()).toBe(true);
  await Effect.runPromise(f.purge);
  expect(await f.files()).toEqual([]);
});

test("interrupting a SQLite snapshot keeps a purge out until its archive has stopped changing", async () => {
  const f = await setup();
  const order: string[] = [];
  const packing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const open = fs.open;
  const gated = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    if (String(args[0]).includes(".tar.tmp-")) {
      packing.resolve();
      await resume.promise;
      const handle = await open(...args);
      order.push("packed");
      return handle;
    }
    return open(...args);
  });
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const capture = yield* Effect.forkChild(f.persist(f.stateStore));
        yield* Effect.promise(() => packing.promise);
        const interrupt = yield* Effect.forkChild(Fiber.interrupt(capture));
        const purge = yield* Effect.forkChild(
          f.purge.pipe(Effect.tap(() => Effect.sync(() => order.push("purged")))),
        );
        yield* Effect.sleep("200 millis");
        resume.resolve();
        yield* Fiber.join(interrupt);
        yield* Fiber.join(purge);
      }),
    );
  } finally {
    gated.mockRestore();
  }
  expect(order).toEqual(["packed", "purged"]);
  expect(await f.files()).toEqual([]);
});
