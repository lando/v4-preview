import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { FilePermissionError, StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, appIdentityKey, appliedPlanRecord } from "@lando/sdk/schema";
import { FileSystem, PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { makeTestSourceStore, withTestSession } from "@lando/source-acquisition/testing";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Exit, Layer } from "effect";
import { COMMAND_INDEX_SCHEMA_VERSION } from "../../src/cache/command-index.ts";
import { appCommandCachePath, appToolingCompilationCachePath } from "../../src/cache/paths.ts";
import { dismissConfigUpgrade, openConfigUpgradeStates } from "../../src/config-upgrade/state.ts";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import { destroyApp, destroyAppAtRoot } from "../../src/operations/destroy.ts";
import { retainForeignArtifacts } from "../../src/operations/retain-foreign-artifacts.ts";
import { appDataIdentityBucketSpecForKey } from "../../src/planner/data-identity.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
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
  test.each(["worker", "copy"] as const)(
    "apps:gc prunes the missing folder's caches without touching an intentionally retained %s",
    async (artifact) => {
      const f = await fixture();
      const worker = join(f.paths.hostProxyRunDir(f.target.app.id, f.root), "worker.json");
      const retained = artifact === "copy" ? f.records.copy : worker;
      if (artifact === "worker") {
        await mkdir(dirname(worker), { recursive: true, mode: 0o700 });
        await writeFile(
          worker,
          JSON.stringify({
            appId: f.target.app.id,
            appRoot: f.root,
            providerId: lando,
            protocolVersion: 4,
            transport: "unix-socket",
            socketPath: join(dirname(worker), "unused.sock"),
            pid: 2_147_483_647,
            controlToken: "control",
            shimPath: "shim",
            startedAt: "2026-01-01T00:00:00Z",
            sessionId: "session",
            token: "token",
            configDigest: "digest",
          }),
          { mode: 0o600 },
        );
        await rm(f.records.copy);
      }
      await Effect.runPromise(
        retainForeignArtifacts(f.root, lando, [f.target.app.id]).pipe(Effect.provide(f.layer)),
      );
      const original = await Bun.file(retained).text();
      await rm(f.root, { recursive: true });
      const pruneMissing = prepareAppsGc({ volumes: true }, { prune: true }).pipe(
        Effect.flatMap(({ prune }) => prune),
        Effect.provide(f.layer),
      );

      const first = await Effect.runPromise(pruneMissing);
      const second = await Effect.runPromise(pruneMissing);

      expect({
        first: first.roots.map(({ outcome }) => outcome),
        second: second.roots.map(({ outcome }) => outcome),
        cache: await Bun.file(f.records.commands ?? "").exists(),
        artifact: await Bun.file(retained).text(),
      }).toEqual({ first: ["destroyed"], second: [], cache: false, artifact: original });
    },
  );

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

  test("one apps:gc --prune removes every deleted app that left only app caches", async () => {
    const f = await fixture();
    const shop = join(f.base, "sites", "shop");
    await mkdir(shop);
    await Effect.runPromise(
      seedAppRecords(f.paths, { name: "shop", root: shop, landofile: true }).pipe(Effect.provide(f.layer)),
    );
    await rm(f.records.identity);
    await rm(join(f.base, "sites"), { recursive: true });

    const report = await Effect.runPromise(
      prepareAppsGc({}, { prune: true }).pipe(
        Effect.flatMap(({ prune }) => prune),
        Effect.provide(f.layer),
      ),
    );

    expect(report.roots).toMatchObject([
      { root: f.root, outcome: "destroyed", reason: "Cleanup completed." },
      { root: shop, outcome: "destroyed", reason: "Cleanup completed." },
    ]);
    expect(await tracesOf(f.paths, f.root)).toEqual([]);
    expect(await tracesOf(f.paths, shop)).toEqual([]);
  });

  test("apps:gc finds and forgets a deleted app that only dismissed a config upgrade", async () => {
    const f = await fixture();
    const shop = join(f.base, "sites", "shop");
    await mkdir(shop);
    const kept = { [f.root]: { "example.a": "dismissed" as const } };
    const gc = Effect.gen(function* () {
      yield* dismissConfigUpgrade(f.root, "example.a");
      yield* dismissConfigUpgrade(shop, "example.a");
      yield* Effect.promise(() => rm(shop, { recursive: true }));
      const scoped = yield* prepareAppsGc({ providerId: lando });
      const { report } = yield* prepareAppsGc();
      const { prune } = yield* prepareAppsGc({}, { prune: true });
      const pruned = yield* prune;
      const states = yield* Effect.flatMap(openConfigUpgradeStates, (bucket) => bucket.get);
      return { scoped: scoped.report, report, pruned, states };
    });
    const { scoped, report, pruned, states } = await Effect.runPromise(gc.pipe(Effect.provide(f.layer)));

    expect(scoped.candidates).toEqual([]);
    expect(report.candidates).toMatchObject([{ root: shop, apps: ["shop"], providers: [], appCaches: true }]);
    expect(pruned.roots).toMatchObject([{ root: shop, outcome: "destroyed", reason: "Cleanup completed." }]);
    expect(states).toEqual(kept);
  });

  test("apps:gc still reports other deleted apps when the config upgrade states are unreadable", async () => {
    const f = await fixture();
    const path = join(f.paths.roots.userDataRoot, "config-upgrades.json");
    await writeFile(path, "{broken", { mode: 0o600 });
    await rm(f.root, { recursive: true });

    const { report } = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(f.layer)));

    expect(report.candidates).toMatchObject([{ root: f.root }]);
    expect(report.unreadableRecords).toMatchObject([{ path, kind: "config-upgrades" }]);
  });

  test("apps:gc finds a deleted app whose command cache another Lando version wrote", async () => {
    const f = await fixture();
    const { userCacheRoot } = f.paths.roots;
    for (const cache of [
      appCommandCachePath(userCacheRoot, "blog", f.root),
      appToolingCompilationCachePath(userCacheRoot, f.root),
    ]) {
      const bytes = await Bun.file(cache).bytes();
      new DataView(bytes.buffer, bytes.byteOffset).setBigUint64(4, COMMAND_INDEX_SCHEMA_VERSION - 1n, true);
      await Bun.write(cache, bytes);
    }
    await rm(f.records.identity);
    await rm(f.root, { recursive: true });

    const { report } = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(f.layer)));

    expect(report.candidates).toMatchObject([{ root: f.root, apps: ["blog"], appCaches: true }]);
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
      "log",
      "managedFiles",
      "plan",
      "pluginInputs",
    ]);
  });

  test("the include root record stays for meta:sources:gc, which checks for running commands first", async () => {
    const f = await fixture({ applied: true });
    const lockfile = join(f.root, ".lando.lock.yml");
    const sources = await makeTestSourceStore({ root: join(f.paths.roots.userCacheRoot, "sources") });
    await Effect.runPromise(withTestSession(sources.store, (session) => session.registerRoot(lockfile)));
    await rm(f.root, { recursive: true });

    await Effect.runPromise(
      destroyAppAtRoot(f.root, { yes: true, volumes: true }).pipe(Effect.provide(f.layer)),
    );

    const [record, ...others] = await tracesOf(f.paths, f.root);
    expect(others).toEqual([]);
    expect(await Bun.file(record ?? "").text()).toContain(lockfile);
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
    expect(await exists(keptWithFolder(f.paths, f.app))).toEqual([
      "history",
      "log",
      "managedFiles",
      "plan",
      "pluginInputs",
    ]);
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

describe("a record that cannot be removed", () => {
  /** A file where the shell-history directory belongs, so its records cannot be read or removed. */
  const blockShellHistory = async (f: Awaited<ReturnType<typeof fixture>>): Promise<string> => {
    const shell = join(f.records.history, "..", "..");
    await rm(shell, { recursive: true });
    await writeFile(shell, "not a directory");
    return shell;
  };
  const warnings = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.events.filter((event) => event._tag === "message.warn");
  const prune = (f: Awaited<ReturnType<typeof fixture>>) =>
    Effect.runPromise(
      prepareAppsGc({ volumes: true }, { prune: true }).pipe(
        Effect.flatMap(({ prune }) => prune),
        Effect.provide(f.layer),
      ),
    );

  test("warns with its path, and apps:gc still finds the app until it is gone", async () => {
    const f = await fixture();
    await rm(f.root, { recursive: true });
    const shell = await blockShellHistory(f);

    const result = await Effect.runPromise(
      destroyAppAtRoot(f.root, { yes: true, volumes: true }).pipe(Effect.provide(f.layer)),
    );

    expect(result.outcome).toBe("destroyed");
    expect(warnings(f)).toMatchObject([{ code: "LANDO_APP_RECORD_NOT_REMOVED", context: { path: shell } }]);
    expect(await exists(f.records)).toEqual(["commands", "plan"]);

    await rm(shell);
    expect((await prune(f)).roots).toMatchObject([
      { root: f.root, outcome: "destroyed", reason: "Cleanup completed." },
    ]);
    expect(await tracesOf(f.paths, f.root)).toEqual([]);
  });

  test("does not fail apps:gc --prune, which says the app caches stay", async () => {
    const f = await fixture({ applied: true });
    await rm(f.root, { recursive: true });
    const shell = await blockShellHistory(f);

    const { roots } = await prune(f);

    expect(roots).toMatchObject([
      { root: f.root, outcome: "destroyed", reason: expect.stringContaining("kept app caches") },
    ]);
    expect(warnings(f)).toMatchObject([{ code: "LANDO_APP_RECORD_NOT_REMOVED", context: { path: shell } }]);
  });

  test("names a worker another command started after destroy stopped the app's workers", async () => {
    const f = await fixture({ applied: true });
    await rm(f.root, { recursive: true });
    const directory = f.paths.agentRelayRunDir("ssh", "blog", f.root);
    const started = join(directory, "worker.json");

    await Effect.runPromise(
      Effect.gen(function* () {
        const access = yield* PrivateFileAccessService;
        return yield* destroyAppAtRoot(f.root, { yes: true }).pipe(
          Effect.provideService(PrivateFileAccessService, {
            ...access,
            verify: async (path, kind) => {
              // Destroy stops the SSH relay first, then takes this lock to stop the host proxy.
              if (basename(path).startsWith("host-proxy-worker-") && !(await Bun.file(started).exists()))
                await Bun.write(started, "{}");
              await access.verify(path, kind);
            },
          }),
        );
      }).pipe(Effect.provide(f.layer)),
    );

    expect(warnings(f)).toMatchObject([
      { code: "LANDO_APP_RECORD_NOT_REMOVED", context: { path: directory } },
    ]);
    expect(await Bun.file(started).exists()).toBe(true);
    expect(await exists(f.records)).toContain("commands");
  });

  test("keeps the app findable when it is a build transcript", async () => {
    const f = await fixture({ applied: true });
    await rm(f.root, { recursive: true });
    // Lando refuses to delete build output through a link that leaves its data root.
    const builds = join(f.paths.roots.userDataRoot, "builds");
    await rename(builds, join(f.base, "outside"));
    await symlink(join(f.base, "outside"), builds);

    await Effect.runPromise(
      destroyAppAtRoot(f.root, { yes: true, volumes: true }).pipe(Effect.provide(f.layer)),
    );

    expect(await exists(f.records)).toEqual(["commands", "plan", "transcript"]);
  });

  test.each([{ applied: true }, { applied: false }])(
    "keeps the app findable when build results cannot be cleared (applied=$applied)",
    async (options) => {
      const f = await fixture(options);
      await rm(f.root, { recursive: true });
      // Only the uncleared results index is left to keep the cache.
      await rm(join(f.paths.roots.userDataRoot, "builds"), { recursive: true });

      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const store = yield* StateStore;
          yield* destroyAppAtRoot(f.root, { yes: true, volumes: true }).pipe(
            Effect.provideService(StateStore, {
              ...store,
              open: (spec) =>
                spec.namespace === "build-results-owned"
                  ? Effect.fail(
                      new StateStoreError({
                        reason: "lock",
                        operation: "open",
                        message: "build results are locked",
                        remediation: "Retry.",
                      }),
                    )
                  : store.open(spec),
            }),
          );
        }).pipe(Effect.provide(f.layer)),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(await exists(f.records)).toContain("commands");
    },
  );
});

test("destroying a scratch app that ran in an app's own folder keeps that app's builds", async () => {
  const f = await fixture();
  const id = AppId.make("scratch-blog-123456");
  const scratch = {
    ...f.target,
    plan: { ...f.target.plan, id, name: id, slug: id, extensions: { [SCRATCH_EXTENSION_KEY]: { id } } },
    app: { kind: "scratch" as const, id, root: f.root },
  };

  await Effect.runPromise(destroyApp({ yes: true, volumes: true }, scratch).pipe(Effect.provide(f.layer)));

  expect(await exists(f.records)).toEqual(expect.arrayContaining(["results", "transcript"]));
});
