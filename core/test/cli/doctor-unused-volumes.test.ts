import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAppStorage } from "@lando/engine/operations/storage-list";
import { previewStoragePrune } from "@lando/engine/operations/storage-prune";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { RuntimeLayerFactory } from "@lando/engine/runtime/runtime-layer-factory";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as LandofileServiceLayer from "@lando/engine/services/landofile-live";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import * as ManagedFileTransactionGuardLayer from "@lando/managed-file/transaction-guard";
import { makeLandoPaths } from "@lando/paths";
import { VolumeOperationError } from "@lando/sdk/errors";
import { GlobalConfig, ProviderId } from "@lando/sdk/schema";
import {
  CacheService,
  ConfigService,
  ManagedFileTransactionGuard,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { resilientDoctorReport } from "../../src/cli/commands/doctor-bootstrap";
import { unusedVolumesDoctorChecks } from "../../src/cli/commands/doctor-unused-volumes";
import { atApp, storageTestApp } from "../_support/storage-reset-cli";
import { withCwd } from "../_support/temp-cwd";

const unusedVolumesOf = async (
  overrides: Partial<RuntimeProviderShape>,
  landofile = "name: unused-volumes\nservices:\n  cache:\n    type: redis\n",
) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-doctor-unused-volumes-")));
  await writeFile(join(root, ".lando.yml"), landofile);
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    removeVolume: () => Effect.die("doctor must not remove volumes"),
    ...overrides,
  };
  const config = Schema.decodeUnknownSync(GlobalConfig)({});
  const env = { LANDO_USER_DATA_ROOT: join(root, "data") };
  const store = makeTestStateStore();
  const base = Layer.mergeAll(
    store.layer,
    Layer.succeed(
      ConfigService,
      ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
    ),
    PluginRegistryLayer.layerWith({ user: false }),
    Layer.succeed(PathsService, makeLandoPaths({ env })),
    BunFileSystem.layer,
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make(provider.id)]),
        capabilities: Effect.succeed(provider.capabilities),
        select: () => Effect.succeed(provider),
      }),
    ),
  );
  const runtime = Layer.mergeAll(
    base,
    LandofileServiceLayer.layerDefault.pipe(
      Layer.provide(Layer.merge(base, ManagedFileTransactionGuardLayer.layer)),
    ),
  );
  try {
    const report = await withCwd(
      root,
      () =>
        Effect.runPromise(
          resilientDoctorReport({ env, app: true, fix: true, sections: ["unused-volumes"] }).pipe(
            Effect.provideService(RuntimeLayerFactory, RuntimeLayerFactory.of({ make: () => runtime })),
          ),
        ),
      [root],
    );
    return {
      checks: report.checks.filter(({ section }) => section === "unused-volumes"),
      skipped: report.skipped.filter(({ section }) => section === "unused-volumes"),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("an idle runtime skips the check with its reason and is never inventoried", async () => {
  const result = await unusedVolumesOf({
    getStatus: Effect.succeed({ state: "idle" }),
    listVolumes: () => Effect.die("doctor must not inventory an idle runtime"),
  });
  expect(result).toEqual({
    checks: [],
    skipped: [{ section: "unused-volumes", reason: expect.stringContaining("idle") }],
  });
});

test("an incomplete inventory is a redacted skip, never a pass", async () => {
  const result = await unusedVolumesOf({
    getStatus: Effect.succeed({ state: "running" }),
    listVolumes: (_filter, options) =>
      options?.requireComplete === true
        ? Effect.fail(
            new VolumeOperationError({
              providerId: "test",
              operation: "listVolumes",
              message: "The engine reported an incomplete volume list: password=hunter2-unused-volumes",
              remediation: "Check the engine.",
            }),
          )
        : Effect.succeed([]),
  });
  expect(result.checks).toEqual([]);
  expect(result.skipped).toEqual([
    { section: "unused-volumes", reason: expect.stringContaining("incomplete volume list") },
  ]);
  expect(JSON.stringify(result)).not.toContain("hunter2-unused-volumes");
});

test("a cold remote include skips the check with the command to populate its cache", async () => {
  const result = await unusedVolumesOf(
    { getStatus: Effect.succeed({ state: "running" }) },
    "name: unused-volumes\nincludes:\n  - source: github:acme/fragments\n    path: fragment.yml\n",
  );
  expect(result.checks).toEqual([]);
  expect(result.skipped).toEqual([
    { section: "unused-volumes", reason: expect.stringContaining("lando app:includes:update") },
  ]);
  expect(result.skipped[0]?.reason).not.toContain("--no-network");
});

const snapshotRoots = async (roots: readonly string[]) => {
  const entries = await Promise.all(
    roots.map(async (root) => [
      root,
      ...(await readdir(root, { recursive: true })).map((name) => join(root, name)),
    ]),
  );
  return Promise.all(
    entries
      .flat()
      .sort()
      .map(async (path) => {
        const { size, mtimeNs } = await lstat(path, { bigint: true });
        return { path, size, mtimeNs };
      }),
  );
};

test("storage list, non-preparing prune preview and unused-volumes doctor leave all four roots unchanged", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* storageTestApp;
        const paths = makeLandoPaths({ env: app.host.env });
        const roots = Object.values(paths.roots);
        yield* Effect.promise(() => Promise.all(roots.map((root) => mkdir(root, { recursive: true }))));
        const attempts: string[] = [];
        const refuse = (operation: string) =>
          Effect.sync((): never => {
            attempts.push(operation);
            throw new Error(`Storage inspection attempted ${operation}`);
          });
        const memory = makeTestStateStore().service;
        const store = StateStore.of({
          ...memory,
          open: (spec) =>
            memory.open(spec).pipe(
              Effect.map((bucket) => {
                const write = () => refuse(`write to ${bucket.path}`);
                return {
                  ...bucket,
                  set: write,
                  update: write,
                  modify: write,
                  mutate: write,
                  transition: write,
                  remove: write(),
                };
              }),
            ),
        });
        yield* atApp(
          app,
          Effect.gen(function* () {
            expect((yield* PathsService).roots).toEqual(paths.roots);
            const cache = yield* CacheService;
            const guard = yield* ManagedFileTransactionGuard;
            const before = yield* Effect.promise(() => snapshotRoots(roots));
            yield* Effect.gen(function* () {
              const list = yield* listAppStorage();
              expect(list.stores.find((s) => s.databaseFamily === "mysql")?.mounts).toMatchObject([
                { service: "db", target: "/var/lib/mysql" },
              ]);
              expect(list.unused).toEqual({ observed: true, volumes: [] });
              expect((yield* previewStoragePrune()).volumes).toEqual([]);
              const report = yield* unusedVolumesDoctorChecks({ budgetMs: 10000, redact: (s) => s });
              expect(report.checks).toMatchObject([
                { name: "unused-volumes", subject: "storage-fixture", status: "pass" },
              ]);
            }).pipe(
              Effect.provide(Layer.merge(AppPlannerLayer.layer, LandofileServiceLayer.layerDefault)),
              Effect.provideService(StateStore, store),
              Effect.provideService(CacheService, {
                ...cache,
                write: () => refuse("cache write"),
                writeAtomic: () => refuse("atomic cache write"),
                invalidate: () => refuse("cache invalidation"),
              }),
              Effect.provideService(ManagedFileTransactionGuard, {
                ...guard,
                ensureConsistent: () => refuse("managed-file recovery"),
              }),
            );
            expect(attempts).toEqual([]);
            expect(yield* Effect.promise(() => snapshotRoots(roots))).toEqual(before);
          }),
        );
      }),
    ),
  ));
