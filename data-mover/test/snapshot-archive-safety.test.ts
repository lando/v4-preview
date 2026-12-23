import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";
import { removeSnapshotLeftovers } from "@lando/data-mover/snapshot-captures";
import { sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { type PrivateFileAccess, PrivateFileAccessError } from "@lando/state-store/private-file-access";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { run, runScoped, store, withCatalog } from "./catalog-fixture.ts";
import { tarArchive } from "./tar-fixture.ts";

type Fixture = Parameters<Parameters<typeof withCatalog>[0]>[0];

const tree = tarArchive([{ name: "./payload", data: "database pages" }]);
const abandonedId = "11111111-1111-4111-8111-111111111111";
const guardedId = "22222222-2222-4222-8222-222222222222";
const linkedId = "33333333-3333-4333-8333-333333333333";
const folderId = "44444444-4444-4444-8444-444444444444";
const tempSuffix = "tmp-55555555-5555-4555-8555-555555555555";

const storeDir = (f: Fixture, name = store.store) => join(f.paths.snapshotsDir, f.owner.ownerKey, name);

const seed = async (directory: string, names: ReadonlyArray<string>) => {
  await fs.mkdir(directory, { recursive: true });
  for (const name of names) await fs.writeFile(join(directory, name), "full database copy");
};

const copyOf = (f: Fixture, body: Stream.Stream<Uint8Array>) =>
  f.mover(f.provider({ exportVolume: () => body })).snapshot(store, { volumeSnapshot: "copy" });

const noSpace = () => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });

test.skipIf(process.platform === "win32")("a copy snapshot is owner-only from its first payload byte", () =>
  withCatalog(async (f) => {
    const modes: number[] = [];
    const archives = async () => (await fs.readdir(storeDir(f))).filter((name) => name.includes(".tar"));
    const previous = process.umask(0);
    try {
      await runScoped(
        copyOf(
          f,
          Stream.fromEffect(
            Effect.promise(async () => {
              for (const name of await archives()) {
                const info = await fs.stat(join(storeDir(f), name));
                expect(info.size).toBe(0);
                modes.push(info.mode & 0o777);
              }
              return tree;
            }),
          ),
        ),
      );
    } finally {
      process.umask(previous);
    }
    expect(modes).toEqual([0o600]);
    for (const name of await archives())
      expect((await fs.stat(join(storeDir(f), name))).mode & 0o777).toBe(0o600);
    expect(await archives()).toHaveLength(1);
  }),
);

test("a copy snapshot proves private access to the empty archive before reading the volume", () =>
  withCatalog(async (f) => {
    const calls: string[] = [];
    const record = (step: string) => async (path: string) => {
      expect((await fs.stat(path)).size).toBe(0);
      calls.push(step);
    };
    const access: PrivateFileAccess = { enforce: record("enforce"), verify: record("verify") };
    const provider = f.provider({
      exportVolume: () =>
        Stream.fromEffect(
          Effect.sync(() => {
            calls.push("read");
            return tree;
          }),
        ),
    });
    await runScoped(
      f.mover(provider, f.stateStore, f.registry, access).snapshot(store, { volumeSnapshot: "copy" }),
    );
    expect(calls).toEqual(["enforce", "verify", "read"]);
  }));

test.each(["write", "sync", "sidecar"] as const)(
  "a full disk at %s fails the snapshot with the host path and storage remediation",
  (stage) =>
    withCatalog(async (f) => {
      const open = fs.open;
      const opened = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const handle = await open(...args);
        const name = basename(String(args[0]));
        const target = stage === "sidecar" ? ".json.tmp-" : ".tar.zst.tmp-";
        if (name.includes(target))
          spyOn(handle, stage === "write" ? "write" : "sync").mockImplementation(async () => {
            throw noSpace();
          });
        return handle;
      });
      try {
        const error = await runScoped(copyOf(f, Stream.make(tree)).pipe(Effect.flip));
        expect(error).toMatchObject({
          _tag: "DataTransferError",
          message: expect.stringContaining(join(storeDir(f), "")),
          remediation:
            "Free space or inodes on the host filesystem, or choose another filesystem, then retry.",
          cause: { _tag: "FileIoError", reason: "no-space" },
        });
      } finally {
        opened.mockRestore();
      }
      expect((await f.files()).filter((name) => /\.(json|tar)/u.test(name))).toEqual([]);
      expect(await run(f.mover().listSnapshots({}))).toEqual([]);
    }),
);

test.each(["copy", "native"] as const)("the next %s capture removes what a killed capture left", (mode) =>
  withCatalog(async (f) => {
    const directory = storeDir(f);
    const outside = join(f.root, "outside.tar");
    await fs.writeFile(outside, "not Lando's");
    await seed(directory, [
      `${abandonedId}.tar.zst.${tempSuffix}`,
      `${abandonedId}.tar.zst`,
      `${abandonedId}.tar.gz`,
      `${abandonedId}.tar`,
      `${guardedId}.tar.zst`,
      `${guardedId}.json`,
      "notes.tar",
    ]);
    await fs.mkdir(join(directory, `${folderId}.tar`));
    if (process.platform !== "win32") await fs.symlink(outside, join(directory, `${linkedId}.tar`));
    const kept = [
      `${guardedId}.tar.zst`,
      `${guardedId}.json`,
      "notes.tar",
      `${folderId}.tar`,
      ...(process.platform === "win32" ? [] : [`${linkedId}.tar`]),
    ];

    const handle = await runScoped(f.mover().snapshot(store, { volumeSnapshot: mode }));

    expect((await fs.readdir(directory)).filter((name) => !name.startsWith(handle.id)).sort()).toEqual(
      kept.sort(),
    );
    expect(await fs.readFile(outside, "utf8")).toBe("not Lando's");
  }),
);

test("a leftover that cannot be deleted does not fail the capture", () =>
  withCatalog(async (f) => {
    const leftover = `${abandonedId}.tar.zst`;
    await seed(storeDir(f), [leftover]);
    const unlink = fs.unlink;
    const unlinked = spyOn(fs, "unlink").mockImplementation(async (path) => {
      if (basename(String(path)) === leftover) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return unlink(path);
    });
    try {
      const handle = await runScoped(f.mover().snapshot(store, { volumeSnapshot: "copy" }));
      expect((await run(f.mover().listSnapshots({}))).map((info) => info.id)).toEqual([handle.id]);
    } finally {
      unlinked.mockRestore();
    }
    expect(await fs.readdir(storeDir(f))).toContain(leftover);
  }));

test("a volume named like a SQLite snapshot store never costs SQLite its recovery archive", () =>
  withCatalog(async (f) => {
    const shared = { app: store.app, store: sqliteSnapshotStore("data/site.sqlite") };
    const recovery = `${abandonedId}.tar`;
    await seed(storeDir(f, shared.store), [recovery]);
    await runScoped(f.mover().snapshot(shared, { volumeSnapshot: "copy" }));
    await runScoped(f.mover().snapshot(store, { volumeSnapshot: "copy" }));
    expect(await fs.readdir(storeDir(f, shared.store))).toContain(recovery);
  }));

test("captures of one store through two providers never overlap", () =>
  withCatalog(async (f) => {
    const bothStarted = await run(Deferred.make<void>());
    let started = 0;
    let exporting = 0;
    let overlapped = false;
    const providerFor = (engine: string) =>
      f.provider({
        locateVolume: (ref) =>
          Effect.succeed({ coordinationKey: `${engine}:${ref.store}`, nativeName: ref.store }),
        listVolumes: (filter) =>
          Effect.gen(function* () {
            started += 1;
            if (started === 2) yield* Deferred.succeed(bothStarted, undefined);
            return yield* f.recording.listVolumes(filter);
          }),
        exportVolume: () =>
          Stream.fromEffect(
            Effect.gen(function* () {
              exporting += 1;
              overlapped ||= exporting > 1;
              yield* Deferred.await(bothStarted);
              // The second capture now has every chance to enter while this one is mid-write.
              yield* Effect.sleep("100 millis");
              exporting -= 1;
              return tree;
            }),
          ),
      });
    const handles = await run(
      Effect.all(
        ["docker", "podman"].map((engine) =>
          Effect.scoped(f.mover(providerFor(engine)).snapshot(store, { volumeSnapshot: "copy" })),
        ),
        { concurrency: 2 },
      ),
    );
    expect(overlapped).toBe(false);
    const listed = await run(f.mover().listSnapshots({}));
    expect(listed.map((info) => info.id).sort()).toEqual(handles.map((handle) => handle.id).sort());
    for (const info of listed)
      expect(Bun.file(join(storeDir(f), `${info.id}.${info.format}`)).size).toBe(info.sizeBytes);
  }));

test("an archive that cannot be made private fails with its path and permission advice", () =>
  withCatalog(async (f) => {
    let read = false;
    const refuse = async (path: string) => {
      throw new PrivateFileAccessError(path);
    };
    const provider = f.provider({
      exportVolume: () =>
        Stream.fromEffect(
          Effect.sync(() => {
            read = true;
            return tree;
          }),
        ),
    });
    const error = await runScoped(
      f
        .mover(provider, f.stateStore, f.registry, { enforce: refuse, verify: refuse })
        .snapshot(store, { volumeSnapshot: "copy" })
        .pipe(Effect.flip),
    );
    expect(error).toMatchObject({
      _tag: "DataTransferError",
      message: expect.stringContaining(join(storeDir(f), "")),
      remediation: expect.stringMatching(/permission/u),
    });
    expect(read).toBe(false);
    expect((await f.files()).filter((name) => name.includes(".tar"))).toEqual([]);
  }));

test("interrupting a cleanup keeps the next capture out until its deletions have finished", () =>
  withCatalog(async (f) => {
    await seed(storeDir(f), [`${abandonedId}.tar`]);
    const order: string[] = [];
    const deleting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const unlink = fs.unlink;
    const gated = spyOn(fs, "unlink").mockImplementationOnce(async (path) => {
      deleting.resolve();
      await resume.promise;
      await unlink(path);
      order.push("deleted");
    });
    try {
      await run(
        Effect.gen(function* () {
          const purge = yield* removeSnapshotLeftovers(f, f.owner.ownerKey).pipe(Effect.forkChild);
          yield* Effect.promise(() => deleting.promise);
          const interrupt = yield* Fiber.interrupt(purge).pipe(Effect.forkChild);
          const body = Stream.fromEffect(
            Effect.sync(() => {
              order.push("captured");
              return tree;
            }),
          );
          const capture = yield* Effect.scoped(copyOf(f, body)).pipe(Effect.forkChild);
          yield* Effect.sleep("200 millis");
          resume.resolve();
          yield* Fiber.join(capture);
          yield* Fiber.join(interrupt);
        }),
      );
    } finally {
      gated.mockRestore();
    }
    expect(order).toEqual(["deleted", "captured"]);
  }));

test("purging leftovers waits for an active capture and keeps its snapshot", () =>
  withCatalog(async (f) => {
    const exporting = await run(Deferred.make<void>());
    const finish = await run(Deferred.make<void>());
    await run(
      Effect.gen(function* () {
        const capture = yield* Effect.scoped(
          copyOf(
            f,
            Stream.fromEffect(
              Deferred.succeed(exporting, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as(tree),
              ),
            ),
          ),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(exporting);
        const purge = yield* removeSnapshotLeftovers(f, f.owner.ownerKey).pipe(Effect.forkChild);
        yield* Effect.sleep("100 millis");
        yield* Deferred.succeed(finish, undefined);
        const handle = yield* Fiber.join(capture);
        yield* Fiber.join(purge);
        expect(Bun.file(join(storeDir(f), `${handle.id}.tar.zst`)).size).toBeGreaterThan(0);
      }),
    );
    expect(await run(f.mover().listSnapshots({}))).toHaveLength(1);
  }));

test.skipIf(process.platform === "win32")(
  "cleanup never follows a linked store directory into another owner's snapshots",
  () =>
    withCatalog(async (f) => {
      const elsewhere = join(f.paths.snapshotsDir, "0".repeat(64), "database");
      await seed(elsewhere, [`${abandonedId}.tar`]);
      await fs.mkdir(join(f.paths.snapshotsDir, f.owner.ownerKey));
      await fs.symlink(elsewhere, storeDir(f));
      await run(removeSnapshotLeftovers(f, f.owner.ownerKey));
      await runScoped(f.mover().snapshot(store, { volumeSnapshot: "copy" }));
      expect(await fs.readdir(elsewhere)).toContain(`${abandonedId}.tar`);
    }),
);
