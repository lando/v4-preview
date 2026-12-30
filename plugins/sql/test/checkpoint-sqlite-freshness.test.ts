import { describe, expect, test } from "bun:test";
import { lstatSync } from "node:fs";
import { lstat, mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sqliteHelperImage } from "@lando/container-runtime/data-plane";
import { snapshotArchivePath, sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { makeLandoPaths } from "@lando/paths";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  PortablePath,
  ServiceName,
  SnapshotInfo,
  planAppIdentity,
} from "@lando/sdk/schema";
import { PathsService, RuntimeProvider, StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Cause, DateTime, Effect, Exit, Layer } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { restoreCheckpointSqlite, validateCheckpointSqlite } from "../src/checkpoint-sqlite.ts";
import { checkpointMember } from "../src/checkpoint-target.ts";
import { packSqliteTarFile } from "../src/sqlite-archive.ts";
import { sqliteCommandLockKey } from "../src/sqlite-command-lock.ts";
import { hostSqliteRunner, runHostSqlite as sqlite } from "./support/host-sqlite.ts";

describe("SQLite checkpoint seed", () => {
  const fixture = (path: string, user = "0:0") => {
    const root = AbsolutePath.make(makeProcessTestDir("lando-sqlite-seed-"));
    const service = ServiceName.make("appserver");
    const store = sqliteSnapshotStore(path);
    const plan = makeExecutableAppPlanFixture({
      root,
      id: AppId.make("worktree"),
      services: {
        [service]: makeServicePlanFixture({
          name: service,
          type: "php:8.3",
          user,
          sqlite: { path },
          mounts: [
            {
              type: "bind",
              source: root,
              target: PortablePath.make(root),
              role: "app",
              realization: "passthrough",
              readOnly: false,
            },
          ],
        }),
      },
    });
    const snapshot = SnapshotInfo.make({
      id: "sqlite-snapshot",
      owner: planAppIdentity({ root: AbsolutePath.make("/source") }),
      store: { app: AppId.make("source"), store },
      format: "tar",
      digest: "sha256:test",
      sizeBytes: 12,
      createdAt: DateTime.makeUnsafe("2026-09-11T00:00:00Z"),
      metadata: { service, family: "sqlite", path, version: "3.45.1", recoveryReason: "manual" },
    });
    const request = { plan, service, store, snapshot, seed: true };
    const paths = makeLandoPaths({ userDataRoot: join(root, "state"), env: {} });
    const state = makeTestStateStore().service;
    const services = Layer.mergeAll(
      Layer.succeed(PathsService, paths),
      Layer.succeed(StateStore, state),
      Layer.succeed(RuntimeProvider, {
        ...TestRuntimeProvider,
        inspect: () => Effect.die("No worktree service container exists yet."),
        pullArtifact: ({ ref }) =>
          Effect.succeed({ providerId: plan.provider, ref, digest: sqliteHelperImage.digest }),
        run: hostSqliteRunner(plan.provider),
      }),
    );
    const target = Effect.gen(function* () {
      const member = yield* checkpointMember(request);
      if (member.kind !== "sqlite") return yield* Effect.die("Expected the declared SQLite target.");
      return member;
    });
    const validate = () =>
      target.pipe(
        Effect.flatMap((member) => validateCheckpointSqlite(request, member)),
        Effect.provide(services),
        Effect.runPromise,
      );

    return { root, db: join(root, path), validate, paths, request, state, services, target };
  };

  test.skipIf(process.platform !== "linux")("accepts only a fresh declared file", async () => {
    const { root, db, validate } = fixture("app.sqlite");
    await expect(validate()).resolves.toBeUndefined();
    await expect(lstat(db)).rejects.toMatchObject({ code: "ENOENT" });

    await writeFile(db, "existing checkout data");
    await expect(validate()).rejects.toBeInstanceOf(SqlRecoveryUnavailableError);
    expect(await Bun.file(db).text()).toBe("existing checkout data");

    await Bun.file(db).delete();
    await symlink(join(root, "missing-journal"), `${db}-wal`);
    await expect(validate()).rejects.toBeInstanceOf(SqlRecoveryUnavailableError);
    expect((await lstat(`${db}-wal`)).isSymbolicLink()).toBe(true);
  });

  test.skipIf(process.platform !== "linux")("allows owner-created nested parents", async () => {
    const { root, validate } = fixture("new/nested/site.sqlite");
    await expect(validate()).resolves.toBeUndefined();
    await expect(lstat(join(root, "new"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.skipIf(process.platform !== "linux")("a different writer needs existing parents", async () => {
    const writer = process.getuid?.() === 100 ? "101:200" : "100:200";
    const { root, validate } = fixture("new/nested/site.sqlite", writer);
    await expect(validate()).rejects.toBeInstanceOf(SqlRecoveryUnavailableError);
    await expect(lstat(join(root, "new"))).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(join(root, "new/nested"), { recursive: true });
    await expect(validate()).resolves.toBeUndefined();
  });

  test.skipIf(process.platform !== "linux" || process.getuid?.() === 0).each([
    { mode: 0o500, path: "data/site.sqlite" },
    { mode: 0o600, path: "data/site.sqlite" },
    { mode: 0o500, path: "data/nested/site.sqlite" },
  ])("refuses a parent without write and search access (%p)", async ({ mode, path }) => {
    const { root, validate } = fixture(path);
    await mkdir(join(root, "data"), { mode });
    await expect(validate()).rejects.toBeInstanceOf(SqlRecoveryUnavailableError);
  });

  const races = ["cancel", "database", "wal"] as const;
  test.skipIf(process.platform !== "linux" || Bun.which("sqlite3") === null).each(races)(
    "publishes privately under the command lock without replacing a late arrival (%s)",
    async (race) => {
      const { root, db, paths, request, state, services, target } = fixture("new/nested/site.sqlite");
      const source = join(root, "source.sqlite");
      expect((await sqlite(source, "CREATE TABLE items AS SELECT 42 AS id;")).code).toBe(0);
      const archive = await Effect.runPromise(snapshotArchivePath(paths, request.snapshot));
      await mkdir(dirname(archive), { recursive: true });
      const packed = await Effect.runPromise(packSqliteTarFile(source, archive, "tar"));
      const key = sqliteCommandLockKey(planAppIdentity(request.plan), request.store);
      const compete = () =>
        Effect.runPromise(state.withLock(key, Effect.void, { timeoutMs: 0 }).pipe(Effect.result));
      const controller = new AbortController();
      const modes: number[] = [];
      const late = race === "wal" ? `${db}-wal` : db;
      const outcome = await Effect.runPromiseExit(
        target.pipe(
          Effect.flatMap((member) =>
            restoreCheckpointSqlite(
              {
                ...request,
                snapshot: SnapshotInfo.make({ ...request.snapshot, ...packed }),
                verifyQuiet: Effect.void,
                beforeCommit: Effect.promise(async () => {
                  expect(await compete()).toMatchObject({
                    _tag: "Failure",
                    failure: { lockFailure: "timeout" },
                  });
                  if (race === "cancel") return controller.abort();
                  await mkdir(dirname(db), { recursive: true });
                  await writeFile(late, "external");
                }),
                onCommit: () => modes.push(lstatSync(db).mode & 0o777),
              },
              member,
            ),
          ),
          Effect.provide(services),
        ),
        { signal: controller.signal },
      );
      if (!Exit.isFailure(outcome)) throw new Error("Expected cancellation or a refused publication.");
      expect((await compete())._tag).toBe("Success");
      if (race === "cancel") {
        expect(Cause.hasInterruptsOnly(outcome.cause)).toBe(true);
        expect(modes).toEqual([0o600]);
        expect((await sqlite(db, "SELECT id FROM items;")).value).toBe("42");
        expect(await readdir(dirname(db))).toEqual(["site.sqlite"]);
      } else {
        expect(Cause.squash(outcome.cause)).toBeInstanceOf(SqlRecoveryUnavailableError);
        expect(modes).toEqual([]);
        expect(await Bun.file(late).text()).toBe("external");
        expect(await readdir(dirname(db))).toEqual([race === "wal" ? "site.sqlite-wal" : "site.sqlite"]);
      }
    },
  );
});
