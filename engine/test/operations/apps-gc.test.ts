import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { FilePermissionError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  ServiceName,
  appIdentityKey,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  FileSystem,
  PathsService,
  type ProviderRuntimeSnapshot,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as DiskStateStore from "@lando/state-store/service";
import { Cause, Effect, Exit, Layer } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import { destroyApp, destroyAppAtRoot } from "../../src/operations/destroy.ts";
import { advanceProvision, readProvision } from "../../src/operations/worktree-provision.ts";
import { appDataIdentityBucketSpecForKey } from "../../src/planner/data-identity.ts";
import { TeardownProvider } from "../../src/providers/app-placement.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import {
  openArtifactBuildResults,
  recordArtifactBuildResult,
} from "../../src/services/build-artifact-results.ts";
import { BuildOwner } from "../../src/services/build-owner.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { identityTarget } from "./data-identity-support.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

const providerId = ProviderId.make("lando");
const at = (name: string, root = AbsolutePath.make(`/missing/apps-gc-${name}`)): AppliedAppPlan => {
  const recordedBase = appliedPlanRecord(plan);
  return makeAppliedAppPlanFixture({
    ...recordedBase,
    id: AppId.make(name),
    name,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    services: {},
    routes: [],
    fileSync: [],
    primaryService: plan.primaryService,
  });
};

const fixture = (names: readonly string[] = ["one", "two"], retainData = false, foreign = false) => {
  const harness = makeHarness();
  const paths = makeLandoPaths({
    userDataRoot: harness.userDataRoot,
    userCacheRoot: join(harness.userDataRoot, "cache"),
  });
  let plans = names.map((name) => at(name));
  let listed = [providerId];
  const destroyed: string[] = [];
  const fail = new Set<string>();
  const interrupt = new Set<string>();
  let launches = 0;
  let running = true;
  let imageSweeps = 0;
  const ownership: Array<{
    appRoot: AbsolutePath;
    ownerKey: string;
    providerId: ProviderId;
    appIds: AppId[];
    members: Array<{ kind: "volume" | "container"; nativeName: string; appId: AppId }>;
  }> = [];
  const provider = {
    ...TestRuntimeProvider,
    id: providerId,
    listArtifacts: () =>
      Effect.sync(() => {
        imageSweeps += 1;
        return [];
      }),
    getStatus: Effect.sync(() => ({ state: running ? ("running" as const) : ("idle" as const) })),
    ensureReady: Effect.sync(() => {
      launches++;
      running = true;
    }),
    cleanupOwnedResources: (root: AbsolutePath, options: { readonly volumes: boolean }) =>
      Effect.gen(function* () {
        if (fail.has(at("gone").id) && root === at("gone").root)
          return yield* new ProviderUnavailableError({
            providerId,
            operation: "destroy",
            message: "Cleanup failed",
            remediation: "Repair provider ownership and retry.",
          });
        for (let index = ownership.length - 1; index >= 0; index -= 1) {
          const hint = ownership[index];
          if (hint === undefined || hint.appRoot !== root) continue;
          hint.members = options.volumes ? [] : hint.members.filter((member) => member.kind === "volume");
          if (hint.members.length === 0) ownership.splice(index, 1);
        }
        return {
          servicesRemoved: [],
          networksRemoved: 0,
          volumesRemoved: { data: options.volumes ? 1 : 0, cache: 0 },
        };
      }),
    bringDown: (target: Parameters<typeof TestRuntimeProvider.bringDown>[0]) =>
      Effect.suspend(() => {
        if (interrupt.has(target.app)) return Effect.interrupt;
        if (fail.has(target.app))
          return Effect.fail(
            new ProviderUnavailableError({
              providerId,
              operation: "destroy",
              message: "Cleanup failed",
              remediation: "Repair provider ownership and retry.",
            }),
          );
        destroyed.push(target.app);
        plans = plans.filter((plan) => plan.id !== target.app);
        return Effect.succeed({
          kind: "removed" as const,
          containers: [],
          volumesRemoved: { data: 0, cache: 0 },
        });
      }),
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.sync(() => listed),
    select: () => Effect.succeed(provider),
    appliedPlansFor: (root) => Effect.sync(() => plans.filter((plan) => plan.root === root)),
    appliedState: (root) =>
      Effect.sync(() => {
        const applied = plans.find((plan) => plan.root === root);
        if (applied !== undefined) return { kind: "applied" as const, plan: applied };
        const hints = ownership.filter((hint) => hint.appRoot === root);
        return hints.length === 0
          ? { kind: "absent" as const }
          : { kind: "owned" as const, ownership: hints };
      }),
    listResourceOwnership: () => Effect.sync(() => ownership),
    resourceOwnership: (_id: ProviderId, root: AbsolutePath) =>
      Effect.sync(() => ownership.find((hint) => hint.appRoot === root)),
    observeRuntime: Effect.sync((): readonly ProviderRuntimeSnapshot[] => [
      {
        providerId,
        runtimeObservation: { state: running ? "running" : "idle" },
        appliedPlans: plans,
        // The idle runtime's containers are only listed once it runs.
        services: running
          ? [...plans, ...(foreign ? [at("foreign")] : [])].map((plan) => ({
              app: plan.id,
              appRoot: plan.root,
              service: ServiceName.make("web"),
              providerId,
              status: "created" as const,
              publications: { status: "unknown" as const },
              containerId: `${plan.id}-web`,
              labels: {
                [LANDO_DATA_ROOT_LABEL]:
                  plan.id === "foreign" ? "/another-data-root" : paths.roots.userDataRoot,
              },
            }))
          : [],
        volumes: retainData
          ? [
              {
                ref: { app: at("one").id, store: "database" },
                labels: { [LANDO_DATA_ROOT_LABEL]: paths.roots.userDataRoot },
                identity: {
                  nativeName: "one-data",
                  coordinationKey: "key",
                  generation: "1",
                  ownerRoot: at("one").root,
                  origin: "created",
                },
              },
            ]
          : [],
      },
    ]),
  });
  const layer = Layer.mergeAll(
    harness.layer,
    Layer.succeed(PathsService, paths),
    BunFileSystem.layer,
    Layer.succeed(RuntimeProviderRegistry, registry),
  );
  return {
    layer,
    events: harness.events,
    paths,
    ownership,
    destroyed,
    fail,
    interrupt,
    launches: () => launches,
    imageSweeps: () => imageSweeps,
    add: (name: string, root?: AbsolutePath) => {
      plans.push(at(name, root));
    },
    changePlan: () => {
      plans = plans.map((plan) => ({ ...plan, name: "changed after confirmation" }));
    },
    idle: () => {
      running = false;
    },
    vanishUnscanned: () => {
      plans = [];
      listed = [];
    },
  };
};

test.each([
  [false, 2],
  [true, 2],
  [false, 12],
] as const)(
  "GC coalesces sweeps and counts retained images (purge=%p, roots=%p)",
  async (purgeCaches, count) => {
    const names = Array.from({ length: count }, (_, index) => `gc-root-${index}`);
    const f = fixture(names);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const bucket = yield* openArtifactBuildResults(yield* StateStore);
        for (const name of names)
          yield* recordArtifactBuildResult(bucket, {
            owner: BuildOwner.fromPlan(at(name)).key,
            providerId: "lando",
            phase: "artifact",
            service: ServiceName.make("web"),
            buildKey: name,
            artifactRef: `built-${name}`,
            artifactOrigin: "build",
            outcome: "complete",
            durationMs: 1,
            transcriptPath: AbsolutePath.make("/tmp/gc.log"),
          });
        const prepared = yield* prepareAppsGc({ purgeCaches });
        const report = yield* prepared.prune;
        return { report, index: yield* bucket.get };
      }).pipe(Effect.provide(f.layer)),
    );
    expect(f.imageSweeps()).toBe(1);
    expect(result.report.builtImages).toEqual({
      removed: 0,
      released: purgeCaches ? 0 : Math.min(count, 10),
      inUse: [],
    });
    expect(result.index?.results.map((entry) => [entry.buildKey, entry.releasedAt !== undefined])).toEqual(
      purgeCaches
        ? []
        : names
            .toSorted()
            .slice(-10)
            .map((name) => [name, true]),
    );
  },
);

test("report lists missing roots without preparing the runtime or destroying apps", async () => {
  const f = fixture();
  const { report: result } = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(f.layer)));
  expect(result.candidates.map((candidate) => candidate.apps.map(String))).toEqual([["one"], ["two"]]);
  expect(result.prune).toBe(false);
  expect(f.destroyed).toEqual([]);
  expect(f.launches()).toBe(0);
});

test("prune never selects another data root's missing app", async () => {
  const f = fixture(["one"], false, true);
  const prepared = await Effect.runPromise(prepareAppsGc({}).pipe(Effect.provide(f.layer)));
  await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  expect(f.destroyed).toEqual(["one"]);
});

const hostWorkerRecord = (root: AbsolutePath) => ({
  appId: "gone",
  appRoot: root,
  providerId,
  protocolVersion: 4,
  transport: "unix-socket",
  socketPath: "unused-test-socket",
  pid: 2_147_483_647,
  controlToken: "test-control",
  shimPath: "unused-test-shim",
  startedAt: "2026-01-01T00:00:00Z",
  sessionId: "test-session",
  token: "test-token",
  configDigest: "test-digest",
});

const relayWorkerRecord = (
  root: AbsolutePath,
  appId: string,
  directory: string,
  provider: ProviderId = providerId,
) => ({
  kind: "ssh",
  appId,
  providerId: provider,
  appRoot: root,
  protocolVersion: 2,
  sessionId: "test-session",
  configDigest: "test-digest",
  pid: 2_147_483_647,
  controlToken: "test-control",
  controlPort: 43210,
  socketName: "relay.sock",
  mount: { _tag: "bind-directory", directory },
});

test("failed provider inventory cleanup keeps the recorded worker", async () => {
  const f = fixture([]);
  const { root, id } = at("gone");
  f.ownership.push({
    appRoot: root,
    ownerKey: appIdentityKey("owner", root),
    providerId,
    appIds: [id],
    members: [{ kind: "container", nativeName: "gone-web", appId: id }],
  });
  f.fail.add(id);
  const directory = f.paths.hostProxyRunDir(id, root);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const record = join(directory, "worker.json");
  await writeFile(record, JSON.stringify(hostWorkerRecord(root)), { mode: 0o600 });

  const result = await Effect.runPromise(
    prepareAppsGc({}, { prune: true }).pipe(
      Effect.flatMap(({ prune }) => prune),
      Effect.provide(f.layer),
    ),
  );
  expect(result.roots).toMatchObject([{ root, outcome: "failed" }]);
  expect(await Bun.file(record).exists()).toBe(true);
});

test("an unretired worker does not count as a destroy change when the record lock fails", async () => {
  const f = fixture([]);
  const { root, id } = at("gone");
  const directory = f.paths.hostProxyRunDir(id, root);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const record = join(directory, "worker.json");
  await writeFile(record, JSON.stringify(hostWorkerRecord(root)), { mode: 0o600 });

  const destroyed = await Effect.runPromise(
    Effect.gen(function* () {
      const access = yield* PrivateFileAccessService;
      return yield* destroyAppAtRoot(root, { yes: true }).pipe(
        Effect.provideService(PrivateFileAccessService, {
          ...access,
          verify: async (path, kind) => {
            if (basename(path).startsWith("host-proxy-worker-")) throw new Error("Worker lock refused");
            await access.verify(path, kind);
          },
        }),
      );
    }).pipe(Effect.provide(f.layer)),
  );
  expect(destroyed.outcome).toBe("unchanged");
  expect(await Bun.file(record).exists()).toBe(true);
  expect(f.events.filter((event) => event._tag === "message.warn")).toMatchObject([
    { code: "LANDO_WORKER_NOT_STOPPED", context: { app: id, root, worker: "host-proxy", record } },
  ]);
});

test("an owner-only worker document without a valid control record cannot claim a root", async () => {
  const f = fixture([]);
  const { root, id } = at("gone");
  const directory = f.paths.hostProxyRunDir(id, root);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "worker.json");
  await writeFile(path, JSON.stringify({ appId: id, appRoot: root }), { mode: 0o600 });
  const { report } = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(f.layer)));
  expect(report.candidates).toEqual([]);
  expect(report.unreadableRecords).toMatchObject([{ path, kind: "worker-state" }]);
});

test("an invalid retention mark keeps a worker visible and retryable", async () => {
  const f = fixture([]);
  const { root, id } = at("gone");
  const directory = f.paths.hostProxyRunDir(id, root);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const record = join(directory, "worker.json");
  const mark = join(directory, ".retained-worker");
  await writeFile(record, JSON.stringify(hostWorkerRecord(root)), { mode: 0o600 });
  await mkdir(mark, { mode: 0o700 });
  const prune = prepareAppsGc({}, { prune: true }).pipe(
    Effect.flatMap(({ prune }) => prune),
    Effect.provide(f.layer),
  );

  const blocked = await Effect.runPromise(prune);
  expect(blocked.roots).toMatchObject([{ root, outcome: "retained" }]);
  expect(blocked.unreadableRecords).toMatchObject([{ path: record, kind: "worker-state" }]);
  expect(await Bun.file(record).exists()).toBe(true);

  await rm(mark, { recursive: true });
  const retried = await Effect.runPromise(prune);
  expect(retried.roots).toMatchObject([{ root, outcome: "destroyed" }]);
  expect(await Bun.file(record).exists()).toBe(false);
});

test("a worker directory listed but not searchable is reported unreadable", async () => {
  const f = fixture([]);
  const { root, id } = at("gone");
  const directory = f.paths.hostProxyRunDir(id, root);
  await mkdir(directory, { recursive: true });
  const { report } = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem;
      return yield* prepareAppsGc().pipe(
        Effect.provideService(FileSystem, {
          ...fs,
          lstat: (path) =>
            path === directory
              ? Effect.fail(new FilePermissionError({ path, message: "Directory is not searchable" }))
              : fs.lstat(path),
        }),
      );
    }).pipe(Effect.provide(f.layer)),
  );
  expect(report.unreadableRecords).toMatchObject([{ path: directory, kind: "worker-state" }]);
});

test("a newer data-identity record carries its writer's upgrade advice", async () => {
  const f = fixture([]);
  const layer = Layer.merge(f.layer, DiskStateStore.layerAt(f.paths.roots));
  const path = await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* StateStore;
      const key = `${appIdentityKey("owner", at("gone").root)}.json`;
      return (yield* store.open(appDataIdentityBucketSpecForKey(key))).path;
    }).pipe(Effect.provide(layer)),
  );
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ version: 100, writtenBy: "99.0.0", data: {} }));
  const { report } = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(layer)));
  expect(report.unreadableRecords).toMatchObject([
    { path, kind: "data-identity", remediation: expect.stringContaining("or a newer Lando") },
  ]);
});

test.each([false, true])(
  "remaining data is intentional only when volumes were not requested: %s",
  async (volumes) => {
    const f = fixture(["one"], true);
    const prepared = await Effect.runPromise(prepareAppsGc({ volumes }).pipe(Effect.provide(f.layer)));
    const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
    expect(f.destroyed).toEqual(["one"]);
    expect(result.roots[0]?.outcome).toBe(volumes ? "retained" : "destroyed");
    if (!volumes) {
      expect(result.roots[0]?.reason).toContain("one-data");
      expect(result.roots[0]?.reason).toContain("--volumes was not set");
    }
  },
);

test("corrupt journals are reported and preserved while unrelated roots are reported and pruned", async () => {
  const base = await mkdtemp(join(tmpdir(), "lando-gc-corrupt-"));
  try {
    const paths = makeLandoPaths({ userDataRoot: join(base, "state") });
    const directory = join(paths.roots.userDataRoot, "accelerated-starts");
    await mkdir(directory, { recursive: true });
    const path = join(directory, `${"a".repeat(64)}.json`);
    await Bun.write(path, "{broken journal");
    const f = fixture();
    const layer = Layer.merge(f.layer, DiskStateStore.layerAt(paths.roots));
    const prepared = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(layer)));
    expect(prepared.report.candidates.map((candidate) => String(candidate.apps[0]))).toEqual(["one", "two"]);
    expect(prepared.report.unreadableJournals).toMatchObject([{ path, _tag: "StateStoreError" }]);
    expect(prepared.report.unreadableJournals[0]?.remediation).toContain("Preserve this journal");
    const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(layer)));
    expect(result.roots.map((root) => root.outcome)).toEqual(["destroyed", "destroyed"]);
    expect(result.unreadableJournals).toMatchObject([{ path, _tag: "StateStoreError" }]);
    expect(await Bun.file(path).text()).toBe("{broken journal");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("prune continues past a failed root and preserves roots found after confirmation", async () => {
  const f = fixture();
  const prepared = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(f.layer)));
  f.fail.add("one");
  f.add("three");
  const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  expect(result.roots[1]).toMatchObject({ outcome: "destroyed" });
  expect(f.destroyed).toEqual(["two"]);
  expect(result.roots.map(({ root, outcome, confirmed }) => ({ root, outcome, confirmed }))).toEqual([
    { root: at("one").root, outcome: "failed", confirmed: true },
    { root: at("two").root, outcome: "destroyed", confirmed: true },
    { root: at("three").root, outcome: "retained", confirmed: false },
  ]);
  expect(result.roots[0]?.error).toMatchObject({
    _tag: "ProviderUnavailableError",
    remediation: "Repair provider ownership and retry.",
  });
});

test("prune does not call a root absent when its provider was not scanned again", async () => {
  const f = fixture(["one"]);
  const prepared = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(f.layer)));
  f.vanishUnscanned();
  const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  expect(result.roots).toMatchObject([{ outcome: "retained", confirmed: true }]);
  expect(f.destroyed).toEqual([]);
});

test("prune confirms the holdings an idle runtime only lists once it runs", async () => {
  const f = fixture(["one"]);
  f.idle();
  const reported = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(f.layer)));
  expect(f.launches()).toBe(0);
  expect(reported.report.candidates).toMatchObject([{ runtimeObserved: false, services: [] }]);

  const prepared = await Effect.runPromise(prepareAppsGc({}, { prune: true }).pipe(Effect.provide(f.layer)));
  expect(f.launches()).toBe(1);
  expect(prepared.report.candidates).toMatchObject([{ runtimeObserved: true, services: ["one/web"] }]);
  const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  expect(result.roots).toMatchObject([{ outcome: "destroyed", confirmed: true }]);
});

test("prune relaunches an owner that went idle after confirmation and still prunes", async () => {
  const f = fixture(["one"]);
  const prepared = await Effect.runPromise(prepareAppsGc({}, { prune: true }).pipe(Effect.provide(f.layer)));
  f.idle();
  const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  expect(f.launches()).toBe(1);
  expect(result.roots).toMatchObject([{ outcome: "destroyed", confirmed: true }]);
});

test("prune retains a root whose folder reappeared after confirmation", async () => {
  const f = fixture(["one"]);
  const prepared = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(f.layer)));
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem;
      return yield* prepared.prune.pipe(
        Effect.provideService(FileSystem, { ...fs, exists: () => Effect.succeed(true) }),
      );
    }).pipe(Effect.provide(f.layer)),
  );
  expect(result.roots[0]).toMatchObject({ outcome: "retained", confirmed: true });
  expect(f.destroyed).toEqual([]);
});

test("a failed provider scan does not hide another provider's roots", async () => {
  const f = fixture(["one"]);
  const { report: result } = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      const broken = ProviderId.make("broken");
      return yield* prepareAppsGc().pipe(
        Effect.provideService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            base: registry,
            list: Effect.succeed([broken, providerId]),
            observeRuntime: Effect.flatMap(TeardownProvider, (id) =>
              id === broken
                ? Effect.fail(
                    new ProviderUnavailableError({
                      providerId: broken,
                      operation: "observe",
                      message: "unreadable",
                      remediation: "Repair the provider state.",
                    }),
                  )
                : (registry.observeRuntime ?? Effect.succeed([])),
            ),
          }),
        ),
      );
    }).pipe(Effect.provide(f.layer)),
  );
  expect(result.candidates.map((candidate) => candidate.apps.map(String))).toEqual([["one"]]);
  expect(result.scans.map((scan) => [String(scan.providerId), scan.runtimeObserved])).toEqual([
    ["broken", false],
    ["lando", true],
  ]);
});

test("prune retains changed resource evidence even when its candidate summary is unchanged", async () => {
  const f = fixture(["one"]);
  const prepared = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(f.layer)));
  f.changePlan();
  const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  expect(result.roots[0]).toMatchObject({ outcome: "retained", confirmed: true });
  expect(f.destroyed).toEqual([]);
});

test("prune preserves interruption and does not start the next root", async () => {
  const f = fixture();
  const prepared = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(f.layer)));
  f.interrupt.add("one");
  const result = await Effect.runPromiseExit(prepared.prune.pipe(Effect.provide(f.layer)));
  expect(Exit.isFailure(result) && Cause.hasInterrupts(result.cause)).toBe(true);
  expect(f.destroyed).toEqual([]);
});

test("an answering runtime does not hide unreadable applied-state records", async () => {
  const f = fixture(["one"]);
  const prepared = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      return yield* prepareAppsGc().pipe(
        Effect.provideService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            base: registry,
            appliedStateInventory: () =>
              Effect.succeed({
                plans: [],
                unreadable: [{ path: "/private/applied-state", reason: "unreadable" }],
              }),
          }),
        ),
      );
    }).pipe(Effect.provide(f.layer)),
  );
  expect(prepared.report.candidates).toHaveLength(1);
  expect(prepared.report.scans[0]).toMatchObject({
    runtimeObserved: true,
    complete: false,
    errorTag: "ProviderUnavailableError",
  });
});

test("an owner that cannot start does not block another owner's confirmation", async () => {
  const healthy = ProviderId.make("lando");
  const broken = ProviderId.make("broken");
  let plans = [
    { ...at("one"), provider: healthy },
    { ...at("two"), provider: broken },
  ];
  let running = false;
  const ownership: Array<{
    appRoot: AbsolutePath;
    members: Array<{ kind: "volume" | "container" }>;
  }> = [];
  const launchFailure = new ProviderUnavailableError({
    providerId: broken,
    operation: "ensureReady",
    message: "Runtime cannot start.",
    remediation: "Repair the runtime.",
  });
  const providerFor = (id: ProviderId) => ({
    ...TestRuntimeProvider,
    id,
    getStatus: Effect.sync(() => ({
      state: id === healthy && running ? ("running" as const) : ("idle" as const),
    })),
    ensureReady:
      id === healthy
        ? Effect.sync(() => {
            running = true;
          })
        : Effect.fail(launchFailure),
    cleanupOwnedResources: (root: AbsolutePath, options: { readonly volumes: boolean }) =>
      Effect.sync(() => {
        for (let index = ownership.length - 1; index >= 0; index -= 1) {
          const hint = ownership[index];
          if (hint === undefined || hint.appRoot !== root) continue;
          hint.members = options.volumes ? [] : hint.members.filter((member) => member.kind === "volume");
          if (hint.members.length === 0) ownership.splice(index, 1);
        }
        return {
          servicesRemoved: [],
          networksRemoved: 0,
          volumesRemoved: { data: options.volumes ? 1 : 0, cache: 0 },
        };
      }),
    bringDown: (target: Parameters<typeof TestRuntimeProvider.bringDown>[0]) =>
      Effect.sync(() => {
        plans = plans.filter((plan) => plan.id !== target.app);
        return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
      }),
  });
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([healthy, broken]),
    select: (target) =>
      Effect.succeed(providerFor(typeof target === "string" ? target : (target?.provider ?? healthy))),
    appliedPlansFor: (root, { providerId } = {}) =>
      Effect.sync(() =>
        plans.filter(
          (plan) => plan.root === root && (providerId === undefined || plan.provider === providerId),
        ),
      ),
    appliedState: (root) =>
      Effect.sync(() => {
        const applied = plans.find((plan) => plan.root === root);
        return applied === undefined
          ? { kind: "absent" as const }
          : { kind: "applied" as const, plan: applied };
      }),
    observeRuntime: Effect.sync((): readonly ProviderRuntimeSnapshot[] =>
      [healthy, broken].map((id) => {
        const owned = plans.filter((plan) => plan.provider === id);
        const observed = id === healthy && running;
        return {
          providerId: id,
          runtimeObservation: { state: observed ? "running" : "unobserved" },
          appliedPlans: owned,
          services: observed
            ? owned.map((plan) => ({
                app: plan.id,
                appRoot: plan.root,
                service: ServiceName.make("web"),
                providerId: id,
                labels: { [LANDO_DATA_ROOT_LABEL]: harness.userDataRoot },
                status: "created" as const,
                publications: { status: "unknown" as const },
                containerId: `${plan.id}-web`,
              }))
            : [],
          volumes: [],
        };
      }),
    ),
  });
  const harness = makeHarness();
  const layer = Layer.mergeAll(
    harness.layer,
    BunFileSystem.layer,
    Layer.succeed(RuntimeProviderRegistry, registry),
  );

  const prepared = await Effect.runPromise(prepareAppsGc({}, { prune: true }).pipe(Effect.provide(layer)));
  expect(prepared.report.candidates).toMatchObject([
    { root: at("one").root, runtimeObserved: true, services: ["one/web"] },
    { root: at("two").root, runtimeObserved: false },
  ]);
  const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(layer)));
  expect(result.roots).toMatchObject([
    { root: at("one").root, outcome: "destroyed" },
    { root: at("two").root, outcome: "failed", error: { message: "Runtime cannot start." } },
  ]);
});

test.each([false, true])(
  "prune retires worker-only state without starting its runtime (idle=%s)",
  async (idle) => {
    const f = fixture([]);
    if (idle) f.idle();
    const root = at("gone").root;
    const dir = f.paths.hostProxyRunDir("gone", root);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const record = join(dir, "worker.json");
    await writeFile(record, JSON.stringify(hostWorkerRecord(root)), {
      mode: 0o600,
    });
    await chmod(record, 0o600);
    const prepared = await Effect.runPromise(
      prepareAppsGc({}, { prune: true }).pipe(Effect.provide(f.layer)),
    );
    expect(prepared.report.candidates).toMatchObject([{ root, workerState: true }]);
    const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
    expect(result.roots).toMatchObject([{ root, outcome: "destroyed" }]);
    expect(f.launches()).toBe(0);
    await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("prune reports worker-only state that went away after confirmation as absent while its runtime is idle", async () => {
  const f = fixture([]);
  f.idle();
  const root = at("gone").root;
  const dir = f.paths.hostProxyRunDir("gone", root);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "worker.json"), JSON.stringify(hostWorkerRecord(root)), { mode: 0o600 });
  const prepared = await Effect.runPromise(prepareAppsGc({}, { prune: true }).pipe(Effect.provide(f.layer)));
  expect(prepared.report.candidates).toMatchObject([{ root, workerState: true }]);
  await rm(dir, { recursive: true });
  const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  expect(result.roots).toMatchObject([{ root, outcome: "unchanged", confirmed: true }]);
  expect(f.launches()).toBe(0);
});

test("a provider-scoped prune retires that provider's host proxy with its relay and leaves another provider's", async () => {
  const f = fixture([]);
  const workers = async (name: string, provider: ProviderId) => {
    const { root } = at(name);
    const host = f.paths.hostProxyRunDir(name, root);
    const relay = f.paths.agentRelayRunDir("ssh", name, root);
    for (const [directory, record] of [
      [host, { ...hostWorkerRecord(root), appId: name, providerId: provider }],
      [relay, relayWorkerRecord(root, name, relay, provider)],
    ] as const) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(join(directory, "worker.json"), JSON.stringify(record), { mode: 0o600 });
    }
    return { root, records: [host, relay].map((directory) => Bun.file(join(directory, "worker.json"))) };
  };
  const scoped = await workers("gone", providerId);
  const other = await workers("elsewhere", ProviderId.make("docker"));
  const prepared = await Effect.runPromise(
    prepareAppsGc({ providerId }, { prune: true }).pipe(Effect.provide(f.layer)),
  );
  expect(prepared.report.candidates).toMatchObject([{ root: scoped.root, workerState: true }]);
  const pruned = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  expect(pruned.roots).toMatchObject([{ root: scoped.root, outcome: "destroyed" }]);
  expect(await Promise.all(scoped.records.map((record) => record.exists()))).toEqual([false, false]);
  expect(await Promise.all(other.records.map((record) => record.exists()))).toEqual([true, true]);
});

test("a provider-scoped prune retires the relay of the applied app it removes", async () => {
  const f = fixture(["one"]);
  const { root, id } = at("one");
  const relay = f.paths.agentRelayRunDir("ssh", id, root);
  await mkdir(relay, { recursive: true, mode: 0o700 });
  const record = join(relay, "worker.json");
  await writeFile(record, JSON.stringify(relayWorkerRecord(root, id, relay)), { mode: 0o600 });
  const pruned = await Effect.runPromise(
    prepareAppsGc({ providerId }, { prune: true }).pipe(
      Effect.flatMap(({ prune }) => prune),
      Effect.provide(f.layer),
    ),
  );
  expect(pruned.roots).toMatchObject([{ root, outcome: "destroyed" }]);
  expect(await Bun.file(record).exists()).toBe(false);
});

test.each(["applied", "owned"] as const)(
  "a provider-scoped destroy of an %s app keeps the host proxy that serves it on another provider",
  async (evidence) => {
    const f = fixture([]);
    const root = AbsolutePath.make(await mkdtemp(join(f.paths.roots.userDataRoot, "app-")));
    const id = AppId.make("moved");
    if (evidence === "applied") f.add(id, root);
    else
      f.ownership.push({
        appRoot: root,
        ownerKey: appIdentityKey("owner", root),
        providerId,
        appIds: [id],
        members: [{ kind: "container", nativeName: "moved-web", appId: id }],
      });
    await writeFile(join(root, ".lando.yml"), "name: moved\n");
    const relay = f.paths.agentRelayRunDir("ssh", id, root);
    const host = f.paths.hostProxyRunDir(id, root);
    for (const [directory, record] of [
      [relay, relayWorkerRecord(root, id, relay)],
      [host, { ...hostWorkerRecord(root), appId: id, providerId: "docker" }],
    ] as const) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(join(directory, "worker.json"), JSON.stringify(record), { mode: 0o600 });
    }
    const result = await Effect.runPromise(
      withResolvedCwd(root, destroyApp({ providerId, yes: true })).pipe(Effect.provide(f.layer)),
    );
    expect(result.outcome).toBe("destroyed");
    expect(await Bun.file(join(relay, "worker.json")).exists()).toBe(false);
    expect(await Bun.file(join(host, "worker.json")).exists()).toBe(true);
  },
);

test("a repeated provider-scoped destroy retires the relay an earlier one left behind", async () => {
  const f = fixture([]);
  const root = AbsolutePath.make(await mkdtemp(join(f.paths.roots.userDataRoot, "app-")));
  await writeFile(join(root, ".lando.yml"), "name: gone\n");
  const docker = ProviderId.make("docker");
  const records = await Promise.all(
    [providerId, docker].map(async (provider) => {
      const app = `gone-${provider}`;
      const directory = f.paths.agentRelayRunDir("ssh", app, root);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const record = join(directory, "worker.json");
      await writeFile(record, JSON.stringify(relayWorkerRecord(root, app, directory, provider)), {
        mode: 0o600,
      });
      return Bun.file(record);
    }),
  );
  const destroy = () =>
    Effect.runPromise(
      withResolvedCwd(root, destroyApp({ providerId, yes: true })).pipe(Effect.provide(f.layer)),
    );
  expect((await destroy()).outcome).toBe("destroyed");
  expect(await Promise.all(records.map((record) => record.exists()))).toEqual([false, true]);
  expect((await destroy()).outcome).toBe("unchanged");
});

test("a repeated destroy retires the worker an earlier destroy left behind", async () => {
  const f = fixture([]);
  const root = AbsolutePath.make(await mkdtemp(join(f.paths.roots.userDataRoot, "app-")));
  const id = AppId.make("gone");
  const directory = f.paths.hostProxyRunDir(id, root);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const record = join(directory, "worker.json");
  await writeFile(record, JSON.stringify(hostWorkerRecord(root)), { mode: 0o600 });
  const desired = { ...plan, id, root, identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) } };
  const target = { ...identityTarget(desired), root, app: { kind: "user" as const, id, root } };
  const destroy = () => Effect.runPromise(destroyApp({ yes: true }, target).pipe(Effect.provide(f.layer)));
  expect((await destroy()).outcome).toBe("destroyed");
  expect(await Bun.file(record).exists()).toBe(false);
  expect((await destroy()).outcome).toBe("unchanged");
});

test("a provider-scoped prune reports and retains the data identity of a root with provider holdings", async () => {
  const f = fixture(["one"]);
  const root = at("one").root;
  const other = at("identity-only").root;
  const layer = Layer.merge(f.layer, DiskStateStore.layerAt(f.paths.roots));
  const { readAppDataIdentity, recordAppDataIdentity } = await import("../../src/planner/data-identity.ts");
  const identity = (appRoot: AbsolutePath) => ({ appRoot, ownerKey: appIdentityKey("owner", appRoot) });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* recordAppDataIdentity(identity(root), "one");
      yield* recordAppDataIdentity(identity(other), "identity-only");
      const prepared = yield* prepareAppsGc({ providerId, volumes: true }, { prune: true });
      const pruned = yield* prepared.prune;
      return {
        report: prepared.report,
        pruned,
        identity: yield* readAppDataIdentity(identity(root)),
      };
    }).pipe(Effect.provide(layer)),
  );
  expect(result.report.candidates.map(({ root, dataIdentity }) => ({ root, dataIdentity }))).toEqual([
    { root, dataIdentity: true },
  ]);
  expect(result.pruned.roots).toMatchObject([
    { root, outcome: "destroyed", reason: expect.stringContaining("--provider") },
  ]);
  expect(result.identity).toMatchObject({ name: "one" });
});

test.each([false, true])(
  "prune keeps a data-identity record with kept data and clears it with volumes: %s",
  async (volumes) => {
    const f = fixture([]);
    const root = at("gone").root;
    const layer = Layer.merge(f.layer, DiskStateStore.layerAt(f.paths.roots));
    const { recordAppDataIdentity } = await import("../../src/planner/data-identity.ts");
    await Effect.runPromise(
      recordAppDataIdentity({ appRoot: root, ownerKey: appIdentityKey("owner", root) }, "gone").pipe(
        Effect.provide(layer),
      ),
    );
    const prepared = await Effect.runPromise(
      prepareAppsGc({ volumes }, { prune: true }).pipe(Effect.provide(layer)),
    );
    expect(prepared.report.candidates).toMatchObject([{ root, dataIdentity: true }]);
    const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(layer)));
    if (volumes) {
      expect(result.roots).toMatchObject([{ root, outcome: "destroyed" }]);
      const again = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(layer)));
      expect(again.report.candidates).toEqual([]);
    } else {
      expect(result.roots[0]?.reason).toContain("data-identity record because --volumes was not set");
      const again = await Effect.runPromise(prepareAppsGc().pipe(Effect.provide(layer)));
      expect(again.report.candidates).toMatchObject([{ root, dataIdentity: true }]);
    }
  },
);

test("prune finds a staged worktree before its first data claim and only retires it with volumes", async () => {
  const f = fixture([]);
  const root = at("staged").root;
  const layer = Layer.merge(f.layer, DiskStateStore.layerAt(f.paths.roots));
  const digest = "b".repeat(64);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* advanceProvision(
        { appRoot: root, name: "staged", request: digest, source: digest, target: digest },
        { operation: "stage" },
      );
      const keep = yield* prepareAppsGc({}, { prune: true });
      expect(keep.report.candidates).toMatchObject([{ root, dataIdentity: true }]);
      yield* keep.prune;
      expect(yield* readProvision(root)).toMatchObject({ phase: "staged" });
      const discard = yield* prepareAppsGc({ volumes: true }, { prune: true });
      yield* discard.prune;
      expect(yield* readProvision(root)).toBeNull();
    }).pipe(Effect.provide(layer)),
  );
});

test("prune says why it kept a data-identity record it could not prove unused", async () => {
  const f = fixture([]);
  const root = at("gone").root;
  const layer = Layer.merge(f.layer, DiskStateStore.layerAt(f.paths.roots));
  const { recordAppDataIdentity } = await import("../../src/planner/data-identity.ts");
  const unreadable = new ProviderUnavailableError({
    providerId,
    operation: "resource-ownership",
    message: "Ownership inventory could not be read.",
    remediation: "Repair the inventory and retry.",
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* recordAppDataIdentity({ appRoot: root, ownerKey: appIdentityKey("owner", root) }, "gone");
      return yield* (yield* prepareAppsGc({ volumes: true }, { prune: true })).prune;
    }).pipe(
      Effect.provideService(EngineRecords, {
        groups: () => Effect.succeed(undefined),
        forget: () => Effect.succeed([]),
        observe: Effect.fail(unreadable),
      }),
      Effect.provide(layer),
    ),
  );
  expect(result.roots).toMatchObject([
    { root, outcome: "retained", reason: expect.stringContaining("Kept the data-identity record because") },
  ]);
});

test.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
] as const)("prune handles ownership-only roots (volumes=%s, idle=%s)", async (volumes, idle) => {
  const f = fixture([]);
  const root = at("gone").root;
  f.ownership.push({
    appRoot: root,
    ownerKey: appIdentityKey("owner", root),
    providerId,
    appIds: [AppId.make("gone")],
    members: [{ kind: "volume", nativeName: "gone-data", appId: AppId.make("gone") }],
  });
  if (idle) f.idle();
  const prepared = await Effect.runPromise(
    prepareAppsGc({ volumes }, { prune: true }).pipe(Effect.provide(f.layer)),
  );
  expect(prepared.report.candidates).toMatchObject([
    { root, ownershipMembers: ["volume:gone-data"], appliedState: false },
  ]);
  expect(f.launches()).toBe(idle ? 1 : 0);
  const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  if (volumes) {
    expect(f.ownership).toEqual([]);
    expect(result.roots).toMatchObject([{ root, outcome: "destroyed" }]);
  } else {
    expect(f.ownership).toHaveLength(1);
    expect(result.roots[0]?.reason).toContain("ownership records for kept volumes (gone-data)");
  }
});
