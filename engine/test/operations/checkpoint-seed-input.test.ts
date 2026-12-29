import { expect, test } from "bun:test";
import {
  type AppPlanBase,
  type AppliedAppPlan,
  type DatabaseConnection,
  PortNumber,
  PortablePath,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import { AppPlanner, LandofileService, RuntimeCwd, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { seedCopyBarrier } from "../../src/operations/checkpoint-seed-copy.ts";
import { loadSeedInput, seedRuntime } from "../../src/operations/checkpoint-seed-input.ts";
import { seedTargetStore } from "../../src/operations/checkpoint-seed-selection.ts";
import { checkpointStores } from "../../src/operations/checkpoint-stores.ts";
import { seedBinding } from "../../src/operations/worktree-request.ts";
import { prepareProvider } from "../../src/providers/prepared.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, checkpointPlan, storeA, storeB } from "./checkpoint-plan-fixture.ts";
import { seedUntilBuild, serverCheckpoint, worktree } from "./checkpoint-seed-fixture.ts";

const seedInput = (source: AppliedAppPlan, target: AppPlanBase, fromCheckpoint?: string) =>
  Effect.gen(function* () {
    const registry = yield* RuntimeProviderRegistry;
    return yield* loadSeedInput(
      {
        sourceRoot: source.root,
        source: seedBinding(source),
        ...(fromCheckpoint === undefined ? {} : { fromCheckpoint }),
      },
      yield* seedRuntime(target),
      undefined,
    ).pipe(
      Effect.provideService(RuntimeProviderRegistry, {
        ...registry,
        resolveAppliedPlan: () => Effect.succeed(source),
      }),
      Effect.provideService(LandofileService, { discover: Effect.die("Source has an applied plan.") }),
      Effect.provideService(AppPlanner, { plan: () => Effect.die("Source has an applied plan.") }),
    );
  });

const sqlite = (plan: AppliedAppPlan, path = "data/example.sqlite") =>
  makeAppliedAppPlanFixture({
    ...plan,
    stores: [],
    services: {
      [alpha]: makeServicePlanFixture({
        name: alpha,
        sqlite: { path },
        mounts: [
          {
            type: "bind",
            role: "app",
            source: plan.root,
            target: PortablePath.make("/app"),
            readOnly: false,
            realization: "passthrough",
          },
        ],
      }),
    },
  });

const database = (plan: AppliedAppPlan, family: DatabaseConnection["family"]) => {
  return makeAppliedAppPlanFixture({
    ...plan,
    stores: [{ name: storeA, scope: "service", kind: "data" }],
    services: {
      [alpha]: makeServicePlanFixture({
        name: alpha,
        type: family,
        connection: {
          family,
          port: PortNumber.make(family === "mssql" ? 1433 : 3306),
          creds: { user: "test", password: "test", database: "app" },
        },
        mounts: [
          {
            type: "volume",
            store: storeA,
            readOnly: false,
            target: PortablePath.make(family === "mssql" ? "/var/opt/mssql" : "/var/lib/mysql"),
          },
        ],
      }),
    },
  });
};

test.each([
  { mode: "live", storeName: (name: string) => (name === storeA ? storeB : storeA) },
  { mode: "checkpoint", storeName: (name: string) => name },
])(
  "$mode seed refuses a worktree that reuses a source volume before provider preparation",
  ({ mode, storeName }) =>
    withApp(async (app) => {
      const target = worktree(app.applied, storeName);
      const { error, preparation } = await seedUntilBuild(app, {
        source: app.applied,
        target,
        ...(mode === "checkpoint" ? { checkpoint: (await app.capture()).id } : {}),
      });
      expect(error).toMatchObject({
        _tag: "AppWorktreeError",
        reason: "seed-volume-collision",
        path: target.root,
      });
      expect(preparation).toEqual([]);
    }),
);

test("an archive checkpoint admits identically named volumes on another provider", () =>
  withApp(async (app) => {
    const { error, preparation } = await seedUntilBuild(app, {
      source: app.applied,
      target: { ...worktree(app.applied, (name) => name), provider: ProviderId.make("other") },
      checkpoint: (await app.capture()).id,
    });
    expect(error).toMatchObject({ cause: { operation: "fixture-build" } });
    expect(preparation).toEqual(["provider", "build"]);
  }));

test("live SQLite is refused before preparing the worktree provider", () =>
  withApp(async (app) => {
    const { error, preparation } = await seedUntilBuild(app, {
      source: sqlite(app.applied),
      target: sqlite(worktree(app.applied)),
    });
    expect(error).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "sqlite-live-seed",
      path: app.applied.root,
    });
    expect(preparation).toEqual([]);
  }));

test.each([
  ["mssql", "mssql"],
  ["mysql", "mariadb"],
] as const)("live %s → %s is rejected before preparing the worktree provider", (from, to) =>
  withApp(async (app) => {
    const { error, preparation } = await seedUntilBuild(app, {
      source: database(app.applied, from),
      target: worktree(database(app.applied, to)),
    });
    expect(preparation).toEqual([]);
    expect(error).toMatchObject({
      reason: "seed-failed",
      cause: {
        _tag: "SqlSeedSourceError",
        sourceFamily: from,
        targetFamily: to,
      },
    });
  }),
);

test("matching live server families remain eligible", () =>
  withApp(async ({ applied, provide }) => {
    const source = database(applied, "mysql");
    const result = await Effect.runPromise(provide(seedInput(source, worktree(source))));
    expect(result.stores.map(({ source }) => source.kind)).toEqual(["sql"]);
  }));

test("whole-volume preparation follows target names and includes checkpoint SQL but not live SQL", () =>
  withApp(async ({ applied, capture, provide, provider }) => {
    const checkpoint = await capture();
    const prepared = await Effect.runPromise(prepareProvider(provider));
    const target = worktree(applied, (name) => `new-${name}`);
    const selection = (id?: string) =>
      Effect.runPromise(
        provide(
          Effect.gen(function* () {
            const input = yield* seedInput(applied, target, id);
            const barrier = yield* seedCopyBarrier(
              { input, plan: target, provider: prepared, participant: undefined },
              new Map(),
            );
            return [...barrier.wholeVolumes].sort();
          }),
        ).pipe(Effect.provideService(RuntimeCwd, target.root)),
      );
    expect(await selection()).toEqual([`new-${storeA}`]);
    expect(await selection(checkpoint.id)).toEqual([`new-${storeA}`, `new-${storeB}`]);
  }, "postgres"));

test("a native checkpoint cannot seed another provider even when the source artifact is intact", () =>
  withApp(async (app) => {
    const checkpoint = await app.capture();
    expect((await app.snapshots())[0]?.native?.provider).toBe(app.applied.provider);
    const { error, preparation } = await seedUntilBuild(app, {
      source: app.applied,
      target: { ...worktree(app.applied, (name) => name), provider: ProviderId.make("other") },
      checkpoint: checkpoint.id,
    });
    expect(preparation).toEqual([]);
    expect(error).toMatchObject({ reason: "provider-mismatch" });
  }, "native"));

test.each([
  ["volumes", "mysql", "mysql", "mariadb", false],
  ["native", "mysql", "mysql", "mariadb", false],
  ["volumes", "mysql", "mariadb", "mysql", false],
  ["volumes", "mysql", "mariadb", "mariadb", false],
  ["volumes", "mssql", "mssql", "mssql", true],
] as const)("%s: %s checkpoint, %s → %s prepares: %s", (layout, family, from, to, compatible) =>
  withApp(async (app) => {
    const checkpoint = await serverCheckpoint(app, family);
    if (layout === "native") expect((await app.snapshots())[0]?.native?.provider).toBe(app.applied.provider);
    const { error, preparation } = await seedUntilBuild(app, {
      source: database(app.applied, from),
      target: worktree(database(app.applied, to)),
      checkpoint: checkpoint.id,
    });
    expect(preparation).toEqual(compatible ? ["provider", "build"] : []);
    expect(error).toMatchObject(
      compatible ? { cause: { operation: "fixture-build" } } : { reason: "database-family-mismatch" },
    );
  }, layout),
);

test("a SQLite checkpoint matches only the same file on a bind, not a different path or a named volume", () =>
  withApp(async ({ applied }) => {
    const [file] = await Effect.runPromise(checkpointStores(sqlite(applied)));
    if (file?.kind !== "sqlite") throw new Error("Missing fixture SQLite file.");
    const target = worktree(applied);
    const match = (plan: AppliedAppPlan) =>
      Effect.flatMap(checkpointStores(plan), (stores) => seedTargetStore(plan, file, stores));
    expect(await Effect.runPromise(match(sqlite(target)))).toMatchObject({ store: file.store });
    for (const incompatible of [
      sqlite(target, "other.sqlite"),
      checkpointPlan(target.root, "sqlite-on-volume"),
    ]) {
      const error = await Effect.runPromise(Effect.flip(match(incompatible)));
      expect(error).toMatchObject({ reason: "store-incompatible" });
    }
  }));

test("an earlier-sorting mount does not displace the recorded holder when seeding a shared volume", () =>
  withApp(async ({ applied, capture, provide }) => {
    const checkpoint = await capture();
    const added = ServiceName.make("aaa");
    const source = makeAppliedAppPlanFixture({
      ...applied,
      services: {
        ...applied.services,
        [added]: makeServicePlanFixture({
          name: added,
          mounts: [
            { type: "volume", store: storeA, target: PortablePath.make("/new-path"), readOnly: false },
          ],
        }),
      },
    });
    const result = await Effect.runPromise(provide(seedInput(source, worktree(applied), checkpoint.id)));
    expect(result.stores.find(({ source }) => source.store === storeA)?.target.service).toBe(alpha);
  }));
