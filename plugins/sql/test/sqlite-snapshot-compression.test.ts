import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeDataMoverService } from "@lando/data-mover/service";
import { sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { makeLandoPaths } from "@lando/paths";
import { ArchiveFormatError, DataTransferError, SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { AppId, ServiceName, type SnapshotInfo } from "@lando/sdk/schema";
import { type EphemeralRunSpec, RuntimeProvider } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { DateTime, Effect, Fiber } from "effect";

import type { SqlCommandDeps } from "../src/command-types.ts";
import { packSqliteTarFile, unpackSqliteTarFile } from "../src/sqlite-archive.ts";
import { extractSqliteSnapshotArchiveToFile } from "../src/sqlite-snapshot-transfer.ts";
import { sqlPlanIdentity } from "../src/views.ts";
import { cleanupSqlTestDeps } from "./support/fakes.ts";
import { executeSqliteCommand } from "./support/sqlite-command.ts";
import { sqlitePayloadFixture } from "./support/sqlite-payload.ts";
import { openSqliteSidecar } from "./support/sqlite-sidecar.ts";
import { sqliteTarFixture } from "./support/sqlite-tar.ts";

const roots: string[] = [];
afterEach(async () => {
  cleanupSqlTestDeps();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const LIVE = "SQLite format 3\0live database changed after the snapshot";

/** A SQLite app over the real on-disk catalog; `.backup` and `.restore` copy the live file as sqlite3 would. */
const fixture = async () => {
  const f = await sqlitePayloadFixture();
  const sqlite = f.deps.sqlite;
  if (sqlite === undefined) throw new Error("Expected SQLite dependencies");
  const { stateStore } = sqlite;
  const paths = makeLandoPaths({
    userConfRoot: join(f.root, "conf"),
    userDataRoot: join(f.root, "state"),
    userCacheRoot: join(f.root, "cache"),
    env: {},
  });
  const mover = makeDataMoverService(
    Effect.succeed(RuntimeProvider.of(TestRuntimeProvider)),
    { redactText: (text) => text, publish: () => Effect.void },
    { paths, stateStore, privateFileAccess: sqlite.privateFileAccess },
  );
  const copyDatabase = async function* (spec: EphemeralRunSpec, input: AsyncIterable<Uint8Array>) {
    const scratch = spec.binds?.[0];
    if (scratch === undefined) throw new Error("Missing scratch bind");
    for await (const chunk of input) {
      const [, command, path] =
        /^\.(backup main|restore) (".*")$/mu.exec(new TextDecoder().decode(chunk)) ?? [];
      if (path !== undefined) {
        const staged = join(scratch.source, String(JSON.parse(path)).slice(scratch.target.length));
        const [from, to] = command === "restore" ? [staged, f.databasePath] : [f.databasePath, staged];
        await writeFile(to, await readFile(from));
      }
      yield chunk;
    }
  };
  const deps: SqlCommandDeps = {
    ...f.deps,
    sqlite: {
      ...sqlite,
      paths,
      run: (spec) =>
        spec.command.at(-1) === "SELECT sqlite_version();"
          ? Effect.succeed({ exitCode: 0, stdout: "3.53.4\n", stderr: "" })
          : sqlite.run(
              spec.stdinStream === undefined
                ? spec
                : { ...spec, stdinStream: copyDatabase(spec, spec.stdinStream) },
            ),
    },
    listSnapshots: mover.listSnapshots,
    resolveSnapshot: mover.resolveSnapshot,
    removeSnapshot: mover.removeSnapshot,
    pruneSnapshots: mover.pruneSnapshots,
  };
  const owner = sqlPlanIdentity(deps.plan);
  const directory = join(paths.ownerSnapshotsDir(owner.ownerKey), sqliteSnapshotStore(f.target.path));
  const run = (input: Parameters<typeof executeSqliteCommand>[1]) =>
    executeSqliteCommand(deps, input, f.target);
  const catalog = (info: SnapshotInfo) =>
    Effect.runPromise(
      openSqliteSidecar(stateStore, directory, info.id).pipe(Effect.flatMap((bucket) => bucket.set(info))),
    );
  const list = () => Effect.runPromise(mover.listSnapshots({ store: sqliteSnapshotStore(f.target.path) }));
  const files = async () => (await readdir(paths.snapshotsDir, { recursive: true })).sort();
  return { ...f, deps, owner, directory, run, catalog, list, files };
};

const storedFacts = (bytes: Uint8Array) => ({
  digest: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  sizeBytes: bytes.byteLength,
});

const legacySnapshot = async (f: Awaited<ReturnType<typeof fixture>>, id: string) => {
  const archive = sqliteTarFixture(f.bytes);
  await mkdir(f.directory, { recursive: true });
  await writeFile(join(f.directory, `${id}.tar`), archive);
  await f.catalog({
    id,
    owner: f.owner,
    store: { app: AppId.make(f.deps.plan.id), store: sqliteSnapshotStore(f.target.path) },
    format: "tar",
    createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
    ...storedFacts(archive),
    metadata: {
      service: ServiceName.make(f.target.name),
      family: "sqlite",
      path: f.target.path,
      version: "3.45.0",
      recoveryReason: "manual",
    },
  });
};

test.each([
  ["default", {}, "tar.zst", (bytes: Uint8Array<ArrayBuffer>) => Bun.zstdDecompressSync(bytes)],
  [
    "zstd",
    { compression: "zstd" },
    "tar.zst",
    (bytes: Uint8Array<ArrayBuffer>) => Bun.zstdDecompressSync(bytes),
  ],
  ["gzip", { compression: "gzip" }, "tar.gz", (bytes: Uint8Array<ArrayBuffer>) => Bun.gunzipSync(bytes)],
  ["none", { compression: "none" }, "tar", (bytes: Uint8Array<ArrayBuffer>) => bytes],
] as const)("%s compression stores a snapshot that restores", async (_name, flags, format, decode) => {
  const f = await fixture();
  const { snapshotId } = await Effect.runPromise(f.run({ action: "snapshot", yes: true, ...flags }));
  if (snapshotId === undefined) throw new Error("Expected a snapshot ID");
  const path = join(f.directory, `${snapshotId}.${format}`);
  const stored = new Uint8Array(await readFile(path));

  expect(await f.list()).toMatchObject([{ id: snapshotId, format, ...storedFacts(stored) }]);
  expect(new Uint8Array(decode(stored))).toEqual(sqliteTarFixture(f.bytes));
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);

  await writeFile(f.databasePath, LIVE);
  await Effect.runPromise(f.run({ action: "restore", snapshotId, yes: true }));
  expect(new Uint8Array(await readFile(f.databasePath))).toEqual(f.bytes);
});

test("an existing uncompressed snapshot still lists and restores, and its recovery snapshot uses zstd", async () => {
  const f = await fixture();
  await legacySnapshot(f, "legacy");
  await writeFile(f.databasePath, LIVE);

  const { recoverySnapshotId } = await Effect.runPromise(
    f.run({ action: "restore", snapshotId: "legacy", yes: true }),
  );

  expect(new Uint8Array(await readFile(f.databasePath))).toEqual(f.bytes);
  const formats = Object.fromEntries((await f.list()).map((info) => [info.id, info.format]));
  expect(formats).toEqual({ legacy: "tar", [String(recoverySnapshotId)]: "tar.zst" });
});

test("pruning removes the archives of every stored format", async () => {
  const f = await fixture();
  await legacySnapshot(f, "legacy");
  for (const compression of ["zstd", "gzip"] as const)
    await Effect.runPromise(f.run({ action: "snapshot", yes: true, compression }));
  expect(await f.list()).toHaveLength(3);

  const { prunedSnapshotIds } = await Effect.runPromise(f.run({ action: "prune", keepLatest: 0, yes: true }));

  expect(prunedSnapshotIds).toHaveLength(3);
  expect((await f.files()).filter((name) => name.includes(".tar"))).toEqual([]);
});

const padded = (archive: Uint8Array, extra: number) => {
  const output = new Uint8Array(archive.byteLength + extra);
  output.set(archive);
  return output;
};
const flipped = (archive: Uint8Array<ArrayBuffer>) => {
  const output = archive.slice();
  const middle = output.byteLength >> 1;
  output.fill(0xff, middle, middle + 16);
  return output;
};
const codecs = [
  ["tar.zst", "zstd", (bytes: Uint8Array<ArrayBuffer>) => Bun.zstdCompressSync(bytes)],
  ["tar.gz", "gzip", (bytes: Uint8Array<ArrayBuffer>) => Bun.gzipSync(bytes)],
] as const;
type Encode = (typeof codecs)[number][2];
const damaged = [
  ["a truncated stream", (tar: Uint8Array<ArrayBuffer>, encode: Encode) => encode(tar).slice(0, -8)],
  [
    "a corrupt stream",
    (tar: Uint8Array<ArrayBuffer>, encode: Encode) => flipped(new Uint8Array(encode(tar))),
  ],
  ["expansion past the declared size", (tar: Uint8Array, encode: Encode) => encode(padded(tar, 64 << 20))],
  [
    "an archive cut inside the payload",
    (tar: Uint8Array<ArrayBuffer>, encode: Encode) => encode(tar.slice(0, 1024)),
  ],
  [
    "an archive missing its terminator",
    (tar: Uint8Array<ArrayBuffer>, encode: Encode) => encode(tar.slice(0, -512)),
  ],
  ["an empty archive", (_tar: Uint8Array, encode: Encode) => encode(new Uint8Array())],
] as const;

for (const [format, compression, encode] of codecs) {
  test.each(damaged)(
    `restoring a ${format} snapshot refuses %s before touching the database`,
    async (_name, damage) => {
      const f = await fixture();
      const { snapshotId } = await Effect.runPromise(f.run({ action: "snapshot", yes: true, compression }));
      const [info] = await f.list();
      if (snapshotId === undefined || info === undefined) throw new Error("Expected a snapshot");
      // Matching digest and size leave the archive's own structure as the only thing that can refuse it.
      const bytes = new Uint8Array(damage(sqliteTarFixture(f.bytes), encode));
      await writeFile(join(f.directory, `${snapshotId}.${format}`), bytes);
      await f.catalog({ ...info, ...storedFacts(bytes) });
      await writeFile(f.databasePath, LIVE);
      const before = await f.files();

      const error = await Effect.runPromise(
        f.run({ action: "restore", snapshotId, yes: true }).pipe(Effect.flip),
      );

      expect(error).toBeInstanceOf(SqlRecoveryUnavailableError);
      expect(await readFile(f.databasePath, "utf8")).toBe(LIVE);
      expect(await f.files()).toEqual(before);
    },
  );
}

test("an archive that expands past its declared size stops decompressing at the excess", async () => {
  const root = await mkdtemp(join(tmpdir(), "sqlite-expansion-"));
  roots.push(root);
  const archive = join(root, "snapshot.tar.zst");
  const tar = sqliteTarFixture(new TextEncoder().encode("SQLite format 3\0payload"));
  // Reading on past the excess would reach the invalid bytes and fail in the codec instead.
  await writeFile(
    archive,
    Buffer.concat([Bun.zstdCompressSync(padded(tar, 64 << 20)), Buffer.alloc(64, 0xff)]),
  );

  const error = await Effect.runPromise(
    unpackSqliteTarFile(archive, join(root, "database.sqlite"), "tar.zst").pipe(Effect.flip),
  );

  expect(error).toBeInstanceOf(ArchiveFormatError);
  expect(await readdir(root)).toEqual(["snapshot.tar.zst"]);
});

test.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
  "a restore that cannot write its scratch file does not blame the snapshot",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "sqlite-scratch-"));
    roots.push(root);
    const archive = join(root, "snapshot.tar");
    await writeFile(archive, sqliteTarFixture(new TextEncoder().encode("SQLite format 3\0payload")));
    const scratch = join(root, "scratch");
    await mkdir(scratch, { mode: 0o500 });

    const error = await Effect.runPromise(
      extractSqliteSnapshotArchiveToFile(
        { path: archive, format: "tar" },
        join(scratch, "database.sqlite"),
        "appserver",
      ).pipe(Effect.flip),
    );

    expect(error).toMatchObject({
      message: "Cannot extract the SQLite snapshot for appserver.",
      remediation: expect.stringContaining("permission"),
    });
  },
);

test("a capture that cannot publish its archive removes the temporary file", async () => {
  const root = await mkdtemp(join(tmpdir(), "sqlite-publish-"));
  roots.push(root);
  const payload = join(root, "source.sqlite");
  await writeFile(payload, "SQLite format 3\0payload");
  const store = join(root, "store");
  // A directory in the archive's place makes the final rename fail.
  await mkdir(join(store, "snapshot.tar.zst"), { recursive: true });

  const error = await Effect.runPromise(
    packSqliteTarFile(payload, join(store, "snapshot.tar.zst"), "tar.zst").pipe(Effect.flip),
  );

  expect(error).toBeInstanceOf(DataTransferError);
  expect(await readdir(store)).toEqual(["snapshot.tar.zst"]);
});

test.each([
  ["packed", 0],
  ["cataloged", 1],
] as const)(
  "cancelling a reset while its recovery snapshot is being %s leaves no scratch copy",
  async (stage, snapshots) => {
    const f = await fixture();
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const pause = async () => {
      reached.resolve();
      await resume.promise;
    };
    const sqlite = f.deps.sqlite;
    if (sqlite === undefined) throw new Error("Expected SQLite dependencies");
    const { stateStore } = sqlite;
    const deps: SqlCommandDeps = {
      ...f.deps,
      sqlite: {
        ...sqlite,
        stateStore: {
          ...stateStore,
          open: (spec) =>
            stage === "cataloged"
              ? Effect.promise(pause).pipe(Effect.andThen(stateStore.open(spec)))
              : stateStore.open(spec),
        },
      },
    };
    const open = fs.open;
    const gated = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (stage === "packed" && String(args[0]).includes(".tar.zst.tmp-")) await pause();
      return handle;
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const reset = yield* Effect.forkChild(
            executeSqliteCommand(deps, { action: "reset", yes: true }, f.target),
          );
          yield* Effect.promise(() => reached.promise);
          const cancel = yield* Effect.forkChild(Fiber.interrupt(reset));
          yield* Effect.sleep("50 millis");
          resume.resolve();
          yield* Fiber.join(cancel);
        }),
      );
    } finally {
      gated.mockRestore();
    }
    expect((await f.files()).filter((name) => name.endsWith(".sqlite"))).toEqual([]);
    expect(await f.list()).toHaveLength(snapshots);
    expect(new Uint8Array(await readFile(f.databasePath))).toEqual(f.bytes);
  },
);

test("interrupting a compressed capture leaves no archive or temporary file", async () => {
  const root = await mkdtemp(join(tmpdir(), "sqlite-interrupt-"));
  roots.push(root);
  const payload = join(root, "source.sqlite");
  await writeFile(payload, "SQLite format 3\0");
  // Sparse, so the capture is still running when it is interrupted.
  await truncate(payload, 4 * 2 ** 30);
  const archive = join(root, "store", "snapshot.tar.zst");
  await mkdir(dirname(archive));

  await Effect.runPromise(
    Effect.gen(function* () {
      const capture = yield* Effect.forkChild(packSqliteTarFile(payload, archive, "tar.zst"));
      yield* Effect.promise(async () => {
        while ((await readdir(dirname(archive))).length === 0) await Bun.sleep(1);
      });
      yield* Fiber.interrupt(capture);
    }),
  );

  expect(await readdir(dirname(archive))).toEqual([]);
});
