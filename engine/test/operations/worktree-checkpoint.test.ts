import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderId, ServiceName } from "@lando/sdk/schema";
import { AppPlanner, RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import {
  createAppCheckpoint,
  removeAppCheckpoint,
  restoreAppCheckpoint,
} from "../../src/operations/app-checkpoint.ts";
import { checkpointStores } from "../../src/operations/checkpoint-stores.ts";
import { resolveWorktreeCheckpoint } from "../../src/operations/worktree-checkpoint.ts";
import { checkpointDatabaseNames, withWorktreeDatabases } from "../../src/operations/worktree-local.ts";
import { advanceProvision } from "../../src/operations/worktree-provision.ts";
import { layerWith } from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import { layer as plannerLayer } from "../../src/services/planner.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { storeA } from "./checkpoint-plan-fixture.ts";

const provider = ProviderId.make(TestRuntimeProvider.id);

test.each(["pending", "unreadable"] as const)(
  "worktree seeding refuses only the selected checkpoint when its retirement journal is %s",
  (state) =>
    withApp(async ({ applied, capture, paths, provide, snapshots }) => {
      const label = "baseline";
      const checkpoint = await Effect.runPromise(provide(createAppCheckpoint({ label })));
      const other = await capture();
      const before = await snapshots();
      const directory = join(paths.checkpointsDir, checkpoint.owner.ownerKey);
      const journal = join(directory, `${checkpoint.id}.removing.json`);
      const record =
        state === "pending" ? await readFile(join(directory, `${checkpoint.id}.json`), "utf8") : "{";
      await writeFile(journal, record);

      for (const reference of [checkpoint.id, label]) {
        const failure = await Effect.runPromise(
          provide(resolveWorktreeCheckpoint(applied, reference)).pipe(Effect.flip),
        );
        expect(failure).toMatchObject(
          state === "pending"
            ? { _tag: "AppCheckpointRestoreError", reason: "checkpoint-retired", checkpointId: checkpoint.id }
            : { _tag: "DataTransferError", operation: "checkpoint-read" },
        );
      }
      const saved = await Effect.runPromise(provide(resolveWorktreeCheckpoint(applied, other.id)));
      expect(saved.id).toBe(other.id);
      expect(await readFile(journal, "utf8")).toBe(record);
      expect(await snapshots()).toEqual(before);
      if (state === "pending") {
        await Effect.runPromise(provide(removeAppCheckpoint({ reference: checkpoint.id })));
        expect((await snapshots()).map(({ id }) => id).sort()).toEqual(
          other.members.map(({ handle }) => handle.id).sort(),
        );
      }
    }),
);

test.each(["staged", "writing", "seeded"] as const)(
  "a %s worktree cannot capture or replace data but keeps its earlier checkpoints available",
  (phase) =>
    withApp(async ({ applied, capture, list, provide, runtimes, snapshots }) => {
      const checkpoint = await capture();
      const before = await runtimes();
      const digest = "a".repeat(64);
      const intent = {
        appRoot: applied.root,
        name: applied.name,
        request: digest,
        source: digest,
        target: digest,
      };
      await Effect.runPromise(
        provide(
          Effect.gen(function* () {
            yield* advanceProvision(intent, { operation: "stage" });
            if (phase !== "staged") yield* advanceProvision(intent, { operation: "begin" });
            if (phase === "seeded")
              yield* advanceProvision(intent, { operation: "seeded", proof: { stores: [storeA], digest } });
          }),
        ),
      );

      const offline = Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          resolveAppliedPlan: () => Effect.die("An unfinished worktree must fail before provider lookup."),
        }),
      );
      const blocked = { _tag: "AppCheckpointConflictError", reason: "unfinished-worktree-seed" };
      const restore = restoreAppCheckpoint({ reference: checkpoint.id, noSnapshot: true });
      expect(
        await Effect.runPromise(provide(createAppCheckpoint().pipe(offline, Effect.flip))),
      ).toMatchObject(blocked);
      expect(await Effect.runPromise(provide(restore.pipe(offline, Effect.flip)))).toMatchObject(blocked);
      expect(await runtimes()).toEqual(before);
      expect((await list()).checkpoints.map(({ id }) => id)).toEqual([checkpoint.id]);
      const saved = await Effect.runPromise(provide(resolveWorktreeCheckpoint(applied, checkpoint.id)));
      expect(saved.id).toBe(checkpoint.id);
      await Effect.runPromise(provide(removeAppCheckpoint({ reference: checkpoint.id })));
      expect(await snapshots()).toEqual([]);
    }),
);

test.each(["mongodb", "mssql", "postgres", "mysql", "mariadb"])(
  "physical %s checkpoint seed preserves only the selected database name",
  async (type) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-worktree-db-name-")));
    const service = ServiceName.make("db");
    const sourcePassword = "OnlySource1!";
    const catalog = layerWith({ app: false, user: false }, bundledPluginModules());
    try {
      const { local, seeded } = await Effect.runPromise(
        Effect.gen(function* () {
          const planner = yield* AppPlanner;
          const plan = (value: unknown) =>
            compileTestLandofile(value, root).pipe(
              Effect.flatMap((landofile) =>
                planner.plan(landofile, {
                  capabilities: { placed: { provider, capabilities: TestRuntimeProvider.capabilities } },
                  purpose: "create",
                  readOnly: true,
                }),
              ),
            );
          const source = yield* plan({
            name: "existing-source",
            services: { db: { type, creds: { password: sourcePassword } }, unselected: { type } },
          });
          const stores = yield* checkpointStores(source);
          const member = stores.find((entry) => entry.service === service);
          if (member === undefined) throw new Error("The source has no checkpoint store for db.");
          const local = withWorktreeDatabases(
            { services: { db: { type }, unselected: { type } } },
            checkpointDatabaseNames(source, stores, [member]),
          );
          const seeded = yield* plan({ name: "new-worktree", ...local });
          return { local, seeded };
        }).pipe(
          Effect.provide(plannerLayer.pipe(Layer.provide(Layer.mergeAll(catalog, pathsServiceLayer())))),
          Effect.provideService(HostProviderOverride, provider),
          Effect.provideService(RuntimeProviderRegistry, makeTestRuntimeProviderRegistry()),
        ),
      );
      expect(local).toEqual({
        services: { db: { type, creds: { database: "existing-source" } }, unselected: { type } },
      });
      expect(seeded.services[service]?.connection?.creds.database).toBe("existing-source");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  },
);
