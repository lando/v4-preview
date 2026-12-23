import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { FilePermissionError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, appIdentityKey, appliedPlanRecord } from "@lando/sdk/schema";
import { FileSystem, PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Layer } from "effect";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import { destroyApp, destroyAppAtRoot } from "../../src/operations/destroy.ts";
import { appDataIdentityBucketSpecForKey } from "../../src/planner/data-identity.ts";
import { keptWithFolder, seedAppRecords, tracesOf } from "./app-trace-support.ts";
import { makeHarness, plan } from "./destroy-progress-topology-support.ts";

const cleanups: string[] = [];
afterEach(async () => {
  for (const path of cleanups.splice(0)) await rm(path, { recursive: true, force: true });
});

const lando = ProviderId.make("lando");

/** An app folder with every host-side record, and optionally the provider's applied plan. */
const fixture = async (options: { readonly applied?: boolean } = {}) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "lando-no-trace-")));
  const harness = makeHarness();
  cleanups.push(base, harness.userDataRoot);
  const paths = makeLandoPaths({
    env: {},
    platform: "linux",
    userDataRoot: join(base, "data"),
    userCacheRoot: join(base, "cache"),
    userConfRoot: join(base, "conf"),
    systemPluginRoot: join(base, "sys"),
  });
  const root = AbsolutePath.make(join(base, "sites", "blog"));
  await mkdir(root, { recursive: true });
  const applied = makeAppliedAppPlanFixture({
    ...appliedPlanRecord(plan),
    id: AppId.make("blog"),
    name: "blog",
    slug: "blog",
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    services: {},
    stores: [],
    primaryService: undefined,
  });
  const target = {
    plan: { ...applied, events: {} },
    root,
    app: { kind: "user" as const, id: applied.id, root },
  };
  let plans = options.applied === true ? [applied] : [];
  const provider = {
    ...TestRuntimeProvider,
    id: lando,
    getStatus: Effect.succeed({ state: "running" as const }),
    listVolumes: () => Effect.succeed([]),
    bringDown: () =>
      Effect.sync(() => {
        plans = [];
        return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
      }),
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([lando]),
    select: () => Effect.succeed(provider),
    appliedPlansFor: (at) => Effect.sync(() => plans.filter((entry) => entry.root === at)),
    appliedState: (at) =>
      Effect.sync(() => {
        const applied = plans.find((entry) => entry.root === at);
        return applied === undefined
          ? { kind: "absent" as const }
          : { kind: "applied" as const, plan: applied };
      }),
    listResourceOwnership: () => Effect.succeed([]),
    observeRuntime: Effect.sync(() => [
      {
        providerId: lando,
        runtimeObservation: { state: "running" as const },
        appliedPlans: plans,
        services: [],
        volumes: [],
      },
    ]),
  });
  const layer = Layer.mergeAll(
    harness.layer,
    Layer.succeed(PathsService, paths),
    Layer.succeed(RuntimeProviderRegistry, registry),
    DiskStateStore.layerAt(paths.roots),
  );
  const app = { name: "blog", root, landofile: true };
  const records = await Effect.runPromise(
    Effect.gen(function* () {
      const seeded = yield* seedAppRecords(paths, app);
      const store = yield* StateStore;
      const identity = yield* store.open(
        appDataIdentityBucketSpecForKey(`${appIdentityKey("owner", root)}.json`),
      );
      yield* identity.set({ name: "blog", appRoot: root });
      return { ...seeded, identity: identity.path };
    }).pipe(Effect.provide(layer)),
  );
  return { base, paths, root, app, target, layer, records, events: harness.events };
};

const exists = async (paths: Readonly<Record<string, string>>): Promise<ReadonlyArray<string>> =>
  (
    await Promise.all(
      Object.entries(paths).map(async ([kind, path]) => ((await Bun.file(path).exists()) ? [kind] : [])),
    )
  )
    .flat()
    .sort();

describe("a destroyed app whose folder is gone leaves nothing that names it", () => {
  test.each([{ applied: true }, { applied: false }])("destroy --root (applied=$applied)", async (options) => {
    const f = await fixture(options);
    // Every seeded record is one the walk can see, so an empty walk later means removal.
    expect(await tracesOf(f.paths, f.root)).toEqual(expect.arrayContaining(Object.values(f.records)));
    await rm(f.root, { recursive: true });

    const result = await Effect.runPromise(
      destroyAppAtRoot(f.root, { yes: true, volumes: true }).pipe(Effect.provide(f.layer)),
    );

    expect(result.outcome).toBe("destroyed");
    expect(await tracesOf(f.paths, f.root)).toEqual([]);
    expect(f.events.filter((event) => event._tag === "message.warn")).toEqual([]);
  });

  test.each([{ applied: true }, { applied: false }])(
    "apps:gc --prune (applied=$applied)",
    async (options) => {
      const f = await fixture(options);
      await rm(f.root, { recursive: true });

      const report = await Effect.runPromise(
        prepareAppsGc({ volumes: true }, { prune: true }).pipe(
          Effect.flatMap(({ prune }) => prune),
          Effect.provide(f.layer),
        ),
      );

      expect(report.roots).toMatchObject([{ root: f.root, outcome: "destroyed" }]);
      expect(await tracesOf(f.paths, f.root)).toEqual([]);
    },
  );

  test("apps:gc finds an app destroyed before its folder was deleted", async () => {
    const f = await fixture({ applied: true });
    await Effect.runPromise(destroyApp({ yes: true, volumes: true }, f.target).pipe(Effect.provide(f.layer)));
    await rm(f.root, { recursive: true });

    const { report, pruned } = await Effect.runPromise(
      Effect.gen(function* () {
        const { report } = yield* prepareAppsGc();
        const { prune } = yield* prepareAppsGc({}, { prune: true });
        return { report, pruned: yield* prune };
      }).pipe(Effect.provide(f.layer)),
    );

    expect(report.candidates).toMatchObject([
      { root: f.root, apps: ["blog"], providers: [], appCaches: true, dataIdentity: false },
    ]);
    expect(pruned.roots).toMatchObject([
      { root: f.root, outcome: "destroyed", reason: "Cleanup completed." },
    ]);
    expect(await tracesOf(f.paths, f.root)).toEqual([]);
  });

  test("destroy --root through a symlinked parent removes records kept under either path", async () => {
    const f = await fixture();
    const linked = join(f.base, "link", "blog");
    await symlink(join(f.base, "sites"), join(f.base, "link"));
    await Effect.runPromise(
      seedAppRecords(f.paths, { name: "blog", root: linked }).pipe(Effect.provide(f.layer)),
    );
    await rm(f.root, { recursive: true });

    await Effect.runPromise(
      destroyAppAtRoot(linked, { yes: true, volumes: true }).pipe(Effect.provide(f.layer)),
    );

    const left = [...(await tracesOf(f.paths, f.root)), ...(await tracesOf(f.paths, linked))];
    expect(left).toEqual([]);
  });
});

describe("records a destroy keeps", () => {
  test("a destroy whose folder exists keeps caches, logs, history, and managed-file journals", async () => {
    const f = await fixture({ applied: true });

    await Effect.runPromise(destroyApp({ yes: true, volumes: true }, f.target).pipe(Effect.provide(f.layer)));

    expect(await exists(f.records)).toEqual([
      "commands",
      "history",
      "include",
      "log",
      "managedFiles",
      "plan",
    ]);
  });

  test("another app of the same name in a different folder loses nothing", async () => {
    const f = await fixture({ applied: true });
    const other = { name: "blog", root: join(f.base, "elsewhere", "blog"), landofile: true };
    await mkdir(other.root, { recursive: true });
    const kept = await Effect.runPromise(seedAppRecords(f.paths, other).pipe(Effect.provide(f.layer)));
    await rm(f.root, { recursive: true });

    await Effect.runPromise(
      destroyAppAtRoot(f.root, { yes: true, volumes: true }).pipe(Effect.provide(f.layer)),
    );

    expect(await tracesOf(f.paths, f.root)).toEqual([]);
    expect(await exists(kept)).toEqual(Object.keys(kept).sort());
  });

  test("a folder Lando cannot read is not gone", async () => {
    const f = await fixture({ applied: true });
    await rm(f.root, { recursive: true });
    let reads = 0;

    await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem;
        // `destroy --root` checks the folder first; the mount fails after that.
        yield* destroyAppAtRoot(f.root, { yes: true, volumes: true }).pipe(
          Effect.provideService(FileSystem, {
            ...fileSystem,
            exists: (path) =>
              path === f.root && ++reads > 1
                ? Effect.fail(new FilePermissionError({ path, message: "Folder is not readable" }))
                : fileSystem.exists(path),
          }),
        );
      }).pipe(Effect.provide(f.layer)),
    );

    expect(reads).toBeGreaterThan(1);
    expect(await exists(keptWithFolder(f.paths, f.app))).toEqual(["history", "log", "managedFiles", "plan"]);
  });

  test("a provider-scoped destroy of a missing folder keeps what another provider may use", async () => {
    const f = await fixture({ applied: true });
    await rm(f.root, { recursive: true });

    await Effect.runPromise(
      destroyAppAtRoot(f.root, { yes: true, providerId: lando }).pipe(Effect.provide(f.layer)),
    );

    expect(await exists(f.records)).toEqual(
      expect.arrayContaining(["certificate", "commands", "history", "log", "managedFiles", "plan"]),
    );
  });
});

test("a record that cannot be removed warns with its path and the destroy still succeeds", async () => {
  const f = await fixture();
  await rm(f.root, { recursive: true });
  const shell = join(f.records.history, "..", "..");
  await rm(shell, { recursive: true });
  await writeFile(shell, "not a directory");

  const result = await Effect.runPromise(
    destroyAppAtRoot(f.root, { yes: true, volumes: true }).pipe(Effect.provide(f.layer)),
  );

  expect(result.outcome).toBe("destroyed");
  expect(f.events.filter((event) => event._tag === "message.warn")).toMatchObject([
    { code: "LANDO_APP_RECORD_NOT_REMOVED", context: { path: shell } },
  ]);
  expect(await tracesOf(f.paths, f.root)).toEqual([]);
});
