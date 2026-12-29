import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sqliteHelperImage } from "@lando/container-runtime/data-plane";
import { snapshotArchivePath, sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { makeLandoPaths } from "@lando/paths";
import { AppCheckpointConflictError, SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, PortablePath, ServiceName, SnapshotInfo, planAppIdentity } from "@lando/sdk/schema";
import { PathsService, RuntimeProvider, StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Cause, DateTime, Effect, Exit } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { captureCheckpointSqlite, restoreCheckpointSqlite } from "../src/checkpoint-sqlite.ts";
import { withSqliteRestoreLocks } from "../src/checkpoint-sqlite-locks.ts";
import { checkpointMember } from "../src/checkpoint-target.ts";
import { packSqliteTarFile, unpackSqliteTarFile } from "../src/sqlite-archive.ts";
import { hostSqliteRunner, runHostSqlite as sqlite } from "./support/host-sqlite.ts";

const foreignWriter = process.getuid?.() === 100 ? "101:200" : "100:200";
const cases = [
  { captureRecovery: true },
  { captureRecovery: false },
  { captureRecovery: true, volume: true },
  { captureRecovery: false, volume: true },
  { captureRecovery: false, interrupt: true },
  { captureRecovery: false, damaged: true },
  { captureRecovery: true, peerRestarted: true },
  { captureRecovery: false, missing: true, peerRestarted: true },
  { captureRecovery: false, missing: true },
  { captureRecovery: false, missing: true, nested: true },
  { captureRecovery: false, missing: true, nested: true, user: foreignWriter },
  { captureRecovery: false, missing: true, nested: true, user: "www-data" },
  { captureRecovery: false, missing: true, nested: true, mode: 0o500 },
  { captureRecovery: false, missing: true, nested: true, mode: 0o600 },
  { captureRecovery: false, missing: true, cancelAtLink: true },
  { captureRecovery: false, missing: true, externalCreates: true },
  { captureRecovery: false, missing: true, interrupt: true },
  { captureRecovery: true, missing: true, user: "www-data" },
];
const runnable = cases.filter(({ mode }) => mode === undefined || process.getuid?.() !== 0);

test.skipIf(process.platform !== "linux" || Bun.which("sqlite3") === null).each(runnable)(
  "checkpoint restore excludes external SQLite writers (%p)",
  async ({ captureRecovery, interrupt, missing, externalCreates, volume, damaged, ...options }) => {
    const { nested, user, mode, cancelAtLink } = options;
    const root = AbsolutePath.make(makeProcessTestDir("lando-checkpoint-sqlite-lock-"));
    const { uid, gid } = await lstat(root);
    const service = ServiceName.make("appserver");
    const path = volume || nested ? "data/site.sqlite" : "site.sqlite";
    const db = join(root, path);
    const source = nested ? join(root, "source.sqlite") : db;
    if (volume || mode !== undefined) await mkdir(dirname(db), mode);
    const store = sqliteSnapshotStore(path);
    const data = { name: "app-data", kind: "data", scope: "app" } as const;
    const app = {
      type: "bind",
      source: root,
      target: PortablePath.make(root),
      role: "app",
      realization: "passthrough",
      readOnly: false,
    } as const;
    const target = PortablePath.make(dirname(db));
    const storage = { type: "volume", store: data.name, target, readOnly: false } as const;
    const plan = makeExecutableAppPlanFixture({
      root,
      stores: volume ? [data] : [],
      services: {
        [service]: makeServicePlanFixture({
          name: service,
          type: "php:8.3",
          ...(user === undefined ? { projectUser: { name: "www-data", uid, gid } } : { user }),
          sqlite: { path },
          mounts: volume ? [app, storage] : [app],
        }),
      },
    });
    const owner = planAppIdentity(plan);
    const paths = makeLandoPaths({ userDataRoot: join(root, "state"), env: {} });
    const create = "CREATE TABLE state(value TEXT); INSERT INTO state VALUES ('checkpoint');";
    expect((await sqlite(source, missing ? `PRAGMA journal_mode=WAL; ${create}` : create)).code).toBe(0);
    const address = {
      owner,
      store: { app: plan.id, store },
      id: "checkpoint-source",
      format: "tar" as const,
    };
    const archive = await Effect.runPromise(snapshotArchivePath(paths, address));
    await mkdir(dirname(archive), { recursive: true });
    const packed = await Effect.runPromise(packSqliteTarFile(source, archive, address.format));
    if (missing) await Bun.file(source).delete();
    else expect((await sqlite(db, "UPDATE state SET value='before restore';")).code).toBe(0);
    const snapshot = SnapshotInfo.make({
      ...address,
      ...packed,
      createdAt: DateTime.makeUnsafe("2026-12-28T00:00:00Z"),
      metadata: { service, family: "sqlite", path, version: "3.45.1", recoveryReason: "manual" },
    });
    const request = { plan, service, store, snapshot, seed: false };
    if (damaged) await Bun.write(archive, "damaged");
    const controller = new AbortController();
    const run = hostSqliteRunner(plan.provider);
    const progress: string[] = [];
    const active = new AppCheckpointConflictError({ message: "Peer restarted.", remediation: "Stop it." });
    const restore = {
      ...request,
      verifyQuiet: options.peerRestarted ? Effect.fail(active) : Effect.void,
      beforeCommit: Effect.sync(() => void progress.push("publishing")),
      onCommit: () => progress.push("committed"),
    };
    const outcome = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const member = yield* checkpointMember(request);
        if (member.kind !== "sqlite") return yield* Effect.die("Expected SQLite checkpoint member.");
        return yield* withSqliteRestoreLocks(
          [request],
          Effect.gen(function* () {
            if (missing) {
              yield* Effect.promise(async () => {
                await expect(lstat(db)).rejects.toMatchObject({ code: "ENOENT" });
                if (externalCreates) {
                  const external = "CREATE TABLE state(value TEXT); INSERT INTO state VALUES ('external');";
                  expect((await sqlite(db, external)).code).toBe(0);
                }
              });
              if (interrupt) return yield* Effect.interrupt;
              yield* restoreCheckpointSqlite(restore, member);
              const writer = yield* Effect.promise(() =>
                sqlite(db, "UPDATE state SET value='write during remaining restore';"),
              );
              expect(writer.stderr).toMatch(/locked|busy/u);
              return undefined;
            }
            const recovery = captureRecovery
              ? yield* captureCheckpointSqlite({ ...request, onCommit: () => undefined }, member)
              : undefined;
            const writer = yield* Effect.promise(() =>
              sqlite(db, "UPDATE state SET value='unprotected write';"),
            );
            yield* restoreCheckpointSqlite(restore, member);
            const laterWriter = yield* Effect.promise(() =>
              sqlite(db, "UPDATE state SET value='write during remaining restore';"),
            );
            expect(writer.code).not.toBe(0);
            expect(writer.stderr).toMatch(/locked|busy/u);
            expect(laterWriter.code).not.toBe(0);
            expect(laterWriter.stderr).toMatch(/locked|busy/u);
            if (interrupt) return yield* Effect.interrupt;
            return recovery;
          }),
          captureRecovery,
        );
      }).pipe(
        Effect.provideService(PathsService, paths),
        Effect.provideService(StateStore, makeTestStateStore().service),
        Effect.provideService(RuntimeProvider, {
          ...TestRuntimeProvider,
          inspect: () =>
            Effect.succeed({
              app: plan.id,
              providerId: plan.provider,
              service,
              status: "exited",
              containerId: "stopped-sqlite",
              imageIdentity: "test-image",
              publications: { status: "missing" },
            }),
          pullArtifact: ({ ref }) =>
            Effect.succeed({ providerId: plan.provider, ref, digest: sqliteHelperImage.digest }),
          run: (spec) =>
            run(spec).pipe(
              Effect.tap(() =>
                cancelAtLink && existsSync(db) ? Effect.sync(() => controller.abort()) : Effect.void,
              ),
            ),
        }),
      ),
      { signal: controller.signal },
    );
    if (nested && (user !== undefined || mode !== undefined)) {
      if (!Exit.isFailure(outcome)) throw new Error("The restore accepted an unsafe writer or parent.");
      expect(Cause.squash(outcome.cause)).toBeInstanceOf(SqlRecoveryUnavailableError);
      expect(progress).toEqual([]);
      if (mode === undefined) await expect(lstat(dirname(db))).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await readdir(dirname(db))).toEqual([]);
      return;
    }
    if (damaged || options.peerRestarted) {
      if (!Exit.isFailure(outcome)) throw new Error("Restore ignored a publication veto.");
      if (options.peerRestarted) expect(Cause.squash(outcome.cause)).toBe(active);
      expect(progress).toEqual([]);
      if (missing) await expect(lstat(db)).rejects.toMatchObject({ code: "ENOENT" });
      else expect((await sqlite(db, "SELECT value FROM state;")).value).toBe("before restore");
      return;
    }
    if (externalCreates) {
      expect(Exit.isFailure(outcome)).toBe(true);
      expect(progress).not.toContain("committed");
      expect((await sqlite(db, "SELECT value FROM state;")).value).toBe("external");
      expect((await readdir(root)).sort()).toEqual([path, "state"]);
      return;
    }
    if (missing && captureRecovery) {
      if (!Exit.isFailure(outcome)) throw new Error("The restore skipped recovery.");
      expect(Cause.squash(outcome.cause)).toMatchObject({
        remediation: expect.stringContaining(`db:restore ${snapshot.id} --service ${service}`),
      });
      await expect(lstat(db)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(root)).toEqual(["state"]);
      return;
    }
    if (interrupt || cancelAtLink) {
      if (!Exit.isFailure(outcome)) throw new Error("The restore scope was not interrupted.");
      expect(Cause.hasInterruptsOnly(outcome.cause)).toBe(true);
      if (missing && !cancelAtLink) {
        await expect(lstat(db)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readdir(root)).toEqual(["state"]);
        return;
      }
    } else if (Exit.isFailure(outcome)) {
      await Effect.runPromise(outcome);
    }
    expect(progress).toEqual(["publishing", "committed"]);
    const restored = await sqlite(db, "SELECT value FROM state;");
    expect(restored).toEqual({ code: 0, value: "checkpoint", stderr: "" });
    if (missing) {
      expect((await sqlite(db, "PRAGMA main.journal_mode;")).value).toBe("delete");
      expect((await lstat(db)).mode & 0o777).toBe(0o600);
      if (nested) expect(await readdir(dirname(db))).toEqual(["site.sqlite"]);
      expect((await readdir(root)).sort()).toEqual([nested ? "data" : path, "state"]);
    }
    if (captureRecovery) {
      if (!Exit.isSuccess(outcome) || outcome.value === undefined)
        throw new Error("No recovery snapshot was captured.");
      const recoveryArchive = await Effect.runPromise(
        snapshotArchivePath(paths, {
          owner,
          store: outcome.value.store,
          id: outcome.value.id,
          format: "tar.zst",
        }),
      );
      const recovered = join(root, "recovered.sqlite");
      await Effect.runPromise(unpackSqliteTarFile(recoveryArchive, recovered, "tar.zst"));
      expect((await sqlite(recovered, "SELECT value FROM state;")).value).toBe("before restore");
    }
  },
);
