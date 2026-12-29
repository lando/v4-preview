import { expect, test } from "bun:test";
import { join } from "node:path";
import { sqliteHelperImage } from "@lando/container-runtime/data-plane";
import { snapshotArchivePath, sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath, PortablePath, ServiceName, planAppIdentity } from "@lando/sdk/schema";
import { PathsService, RuntimeProvider, StateStore, physicalVolumeLockKey } from "@lando/sdk/services";
import { TestRuntimeProvider, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { captureCheckpointSqlite } from "../src/checkpoint-sqlite.ts";
import { withSqliteCaptureLocks } from "../src/checkpoint-sqlite-locks.ts";
import { checkpointMember } from "../src/checkpoint-target.ts";
import { unpackSqliteTarFile } from "../src/sqlite-archive.ts";
import { hostSqliteRunner, runHostSqlite as sqlite } from "./support/host-sqlite.ts";

test.skipIf(process.platform !== "linux" || Bun.which("sqlite3") === null)(
  "manual backup on a read-only mount holds both SQLite command locks through the last file",
  async () => {
    const root = AbsolutePath.make(makeProcessTestDir("lando-checkpoint-sqlite-capture-"));
    const services = [ServiceName.make("first"), ServiceName.make("second")];
    const plan = makeExecutableAppPlanFixture({
      root,
      services: Object.fromEntries(
        services.map((name) => [
          name,
          makeServicePlanFixture({
            name,
            sqlite: { path: `${name}.sqlite` },
            mounts: [
              {
                type: "bind",
                role: "app",
                source: root,
                target: PortablePath.make(root),
                realization: "passthrough",
                readOnly: true,
              },
            ],
          }),
        ]),
      ),
    });
    const owner = planAppIdentity(plan);
    const paths = makeLandoPaths({ userDataRoot: join(root, "state"), env: {} });
    const state = makeTestStateStore().service;
    const targets = services.map((service) => ({
      plan,
      service,
      store: sqliteSnapshotStore(`${service}.sqlite`),
    }));
    const compete = ({ store }: { store: string }) =>
      Effect.runPromise(
        state
          .withLock(physicalVolumeLockKey(`sql-sqlite:${owner.ownerKey}:${store}`), Effect.void, {
            timeoutMs: 0,
          })
          .pipe(Effect.result),
      );
    for (const name of services) {
      const created = await sqlite(
        join(root, `${name}.sqlite`),
        `CREATE TABLE state AS SELECT '${name}' AS value;`,
      );
      expect(created.code).toBe(0);
    }
    const handles = await Effect.runPromise(
      withSqliteCaptureLocks(
        targets.toReversed(),
        Effect.forEach(targets, (input) =>
          Effect.gen(function* () {
            const member = yield* checkpointMember(input);
            if (member.kind !== "sqlite") return yield* Effect.die("Expected SQLite.");
            const handle = yield* captureCheckpointSqlite({ ...input, onCommit: () => {} }, member);
            for (const target of targets) {
              const result = yield* Effect.promise(() => compete(target));
              expect(result).toMatchObject({ _tag: "Failure", failure: { lockFailure: "timeout" } });
            }
            return handle;
          }),
        ),
      ).pipe(
        Effect.provideService(PathsService, paths),
        Effect.provideService(StateStore, state),
        Effect.provideService(RuntimeProvider, {
          ...TestRuntimeProvider,
          inspect: ({ service }) =>
            Effect.succeed({
              app: plan.id,
              providerId: plan.provider,
              service,
              status: "exited",
              containerId: `stopped-${service}`,
              imageIdentity: "test-image",
              publications: { status: "missing" },
            }),
          pullArtifact: ({ ref }) =>
            Effect.succeed({ providerId: plan.provider, ref, digest: sqliteHelperImage.digest }),
          run: hostSqliteRunner(plan.provider),
        }),
      ),
    );
    for (const target of targets) {
      expect((await compete(target))._tag).toBe("Success");
      const handle = handles.find(({ store }) => store.store === target.store);
      if (handle === undefined) throw new Error("No SQLite snapshot.");
      const archive = await Effect.runPromise(
        snapshotArchivePath(paths, { owner, store: handle.store, id: handle.id, format: "tar.zst" }),
      );
      const copy = join(root, `backup-${target.service}.sqlite`);
      await Effect.runPromise(unpackSqliteTarFile(archive, copy, "tar.zst"));
      expect((await sqlite(copy, "SELECT value FROM state;")).value).toBe(target.service);
    }
  },
);
