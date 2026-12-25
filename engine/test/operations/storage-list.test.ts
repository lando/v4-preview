import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import { makeLandoPaths } from "@lando/paths";
import { VolumeOperationError } from "@lando/sdk/errors";
import {
  AbsoluteContainerPath,
  AppId,
  type AppPlan,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  PortNumber,
  ProviderId,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { PathsService, type RuntimeProviderShape, StateStore } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import { listAppStorage } from "../../src/operations/storage-list.ts";
import { pruneAppStorage } from "../../src/operations/storage-prune.ts";
import { layerDefault } from "../../src/services/landofile-live.ts";
import { beforeBatch, interruptManagedFileBatch } from "../services/interrupted-managed-file-batch.ts";
import { web } from "./start-progress-topology-support.ts";
import {
  db,
  dbStore,
  desired,
  fixture,
  queue,
  queueStore,
  resetProvider,
  volumeMount,
} from "./storage-reset-app-support.ts";

const runList = (f: ReturnType<typeof fixture>) => listAppStorage(f.target).pipe(Effect.provide(f.layer));

test("a renamed same-provider realization's holders still belong to the app", async () => {
  const prior = { ...desired, id: AppId.make("before-rename") };
  const provider = resetProvider();
  const f = fixture({
    prior,
    wanted: { ...desired, stores: [], services: {} },
    provider,
    harness: {
      listVolumes: () => provider.listVolumes({}),
    },
  });
  await f.seed();
  expect((await Effect.runPromise(runList(f))).unused).toMatchObject({
    observed: true,
    volumes: expect.arrayContaining([
      {
        store: queueStore,
        scope: "service",
        usage: { kind: "held", holders: [expect.any(String)], heldBy: "app" },
      },
    ]),
  });
  const before = await f.generations();
  const pruned = await Effect.runPromise(pruneAppStorage(undefined, f.target).pipe(Effect.provide(f.layer)));
  expect(pruned).toMatchObject({
    removed: [],
    containersRemoved: [],
    skipped: expect.arrayContaining([
      { store: queueStore, scope: "service", reason: "held", holders: [expect.any(String)], heldBy: "app" },
    ]),
  });
  expect(await f.generations()).toEqual(before);
});

test("split placement directs storage users to provider-specific retirement", async () => {
  const f = fixture({
    harness: {
      appliedPlans: [
        appliedPlanRecord(desired),
        appliedPlanRecord({
          ...desired,
          id: AppId.make("before-rename"),
          provider: ProviderId.make("docker"),
        }),
      ],
    },
  });
  const failure = await Effect.runPromise(Effect.flip(runList(f)));
  expect(failure.remediation).toContain("lando destroy --provider=docker");
  expect(failure.remediation).toContain("lando destroy --provider=lando");
});

test("reset eligibility is per mount even when a store is mounted whole and by subpath", async () => {
  const home = { name: "home", kind: "data", scope: "service" } as const;
  const cache = { name: "cache", kind: "cache", scope: "global" } as const;
  const global = { name: "global-data", kind: "data", scope: "global" } as const;
  const shared = { name: "shared", kind: "data", scope: "app" } as const;
  const homePath = AbsoluteContainerPath.make("/home/lando");
  const job = ServiceName.make("prepare");
  const dependencies = { name: "dependencies", kind: "data", scope: "app" } as const;
  const dependencyMount = volumeMount(dependencies.name, "/app/.venv");
  const preparedBy = [{ service: job, condition: "service_completed_successfully", required: true }] as const;
  const { sqlite: _sqlite, nonSqlCreds: _nonSqlCreds, connection: _connection, ...database } = web;
  const wanted: AppPlan = makeAppPlanFixture({
    ...desired,
    stores: [
      home,
      cache,
      global,
      shared,
      dependencies,
      { name: dbStore, scope: "service", kind: "data" },
      { name: "unmounted", scope: "service", kind: "data" },
    ],
    services: {
      [db]: makeServicePlanFixture({
        ...database,
        name: db,
        connection: {
          family: "mysql",
          port: PortNumber.make(3306),
          creds: { user: "lando", database: "app", password: "lando" },
        },
        dependsOn: preparedBy,
        mounts: [
          volumeMount(dbStore, "/var/lib/mysql"),
          volumeMount(shared.name, "/whole"),
          volumeMount(cache.name, "/cache"),
          dependencyMount,
        ],
      }),
      [queue]: makeServicePlanFixture({
        ...web,
        name: queue,
        dependsOn: preparedBy,
        home: { state: "persisted", store: home.name, target: homePath },
        mounts: [
          { ...volumeMount(shared.name, "/part"), subpath: "public" },
          volumeMount(home.name, homePath),
          volumeMount(global.name, "/global"),
          dependencyMount,
        ],
      }),
      [job]: makeServicePlanFixture({
        ...web,
        name: job,
        mounts: [dependencyMount],
        extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "python", consumers: [db, queue] } },
      }),
    },
    primaryService: desired.primaryService,
  });
  const result = await Effect.runPromise(runList(fixture({ wanted, prior: null })));
  expect(
    result.stores.map(({ store, role, mounts }) => [
      store,
      role,
      mounts.map(({ service, target, serviceReset, pathReset }) => [
        service,
        target,
        serviceReset,
        pathReset,
      ]),
    ]),
  ).toEqual([
    ["home", "home", [["queue", "/home/lando", "home", true]]],
    ["cache", "cache", [["db", "/cache", "cache", false]]],
    ["global-data", "data", [["queue", "/global", "global", false]]],
    [
      "shared",
      "data",
      [
        ["db", "/whole", "shared", true],
        ["queue", "/part", "subpath", false],
      ],
    ],
    [
      "dependencies",
      "dependency-environment",
      [db, queue, job].map((service) => [service, "/app/.venv", "shared", true]),
    ],
    [dbStore, "data", [["db", "/var/lib/mysql", "replaced", true]]],
    ["unmounted", "data", []],
  ]);
  expect(result.stores.find(({ store }) => store === dbStore)?.databaseFamily).toBe("mysql");
});

test("service reset replaces the stores the list identifies for that service", async () => {
  const f = fixture();
  await f.seed();
  const result = await Effect.runPromise(runList(f));
  const expected = result.stores.filter(({ mounts }) =>
    mounts.some(({ service, serviceReset }) => service === db && serviceReset === "replaced"),
  );
  expect(expected.map(({ store }) => store)).toEqual([dbStore]);
  expect((await f.reset()).storage.reset.map(({ store }) => store)).toEqual(
    expected.map(({ store }) => store),
  );
});

test("native presence follows storage creation and removal", async () => {
  const f = fixture();
  await f.seed();
  const presence = () =>
    Effect.runPromise(runList(f)).then(
      ({ stores }) => stores.find(({ store }) => store === dbStore)?.presence,
    );
  expect(await presence()).toBe("present");
  await Effect.runPromise(
    Effect.scoped(
      f.provider.bringDown({ app: desired.id, plan: desired }, { containers: "remove", volumes: true }),
    ),
  );
  expect(await presence()).toBe("absent");
});

test("lists through the applied owner when the default provider changed", async () => {
  const provider = resetProvider();
  const owner: RuntimeProviderShape = { ...provider, id: "lando" };
  const f = fixture({
    provider,
    prior: desired,
    wanted: { ...desired, provider: ProviderId.make("docker") },
    harness: {
      selectProvider: (target) =>
        target === "lando" ? Effect.succeed(owner) : Effect.die("selected the changed default provider"),
    },
  });
  await f.seed();
  const result = await Effect.runPromise(runList(f));
  expect(result.stores.find(({ store }) => store === dbStore)?.presence).toBe("present");
  expect(result.unused).toEqual({ observed: true, volumes: [] });
});

test("an idle runtime gives unknown presence without preparing the runtime or taking the app lock", async () => {
  const f = fixture({
    harness: {
      providerOverrides: {
        getStatus: Effect.succeed({ state: "idle" }),
        ensureReady: Effect.die("storage list must not prepare the runtime"),
        volumeHolders: () => Effect.die("storage list must not query an idle engine"),
      },
      listVolumes: () => Effect.die("storage list must not query an idle engine"),
    },
  });
  const result = await Effect.runPromise(
    withAppMutationLock(
      f.target.app,
      Effect.promise(() => Effect.runPromise(runList(f))).pipe(Effect.timeout("3 seconds")),
    ).pipe(Effect.provide(f.layer)),
  );
  expect(result.stores.map(({ presence }) => presence)).toEqual(["unknown", "unknown", "unknown"]);
  expect(result.unused.observed).toBe(false);
});

test("removed stores report existing holders, then no holders when the container is removed", async () => {
  const wanted = {
    ...desired,
    stores: desired.stores.filter(({ name }) => name !== queueStore),
    services: { [web.name]: desired.services[web.name] ?? web },
  };
  const provider = resetProvider();
  const f = fixture({ wanted, prior: desired, provider, harness: { listVolumes: provider.listVolumes } });
  await f.seed();
  const observed = await Effect.runPromise(runList(f));
  expect(observed.unused).toMatchObject({
    observed: true,
    volumes: [
      {
        store: queueStore,
        usage: {
          kind: "removed-service",
          containers: [{ service: queue, container: (await f.inspect(queue)).containerId }],
        },
      },
    ],
  });
  await Effect.runPromise(
    Effect.scoped(
      provider.bringDown({ app: desired.id, plan: desired }, { containers: "remove", volumes: false }),
    ),
  );
  const released = await Effect.runPromise(runList(f));
  expect(released.unused).toMatchObject({
    observed: true,
    volumes: [{ store: queueStore, usage: { kind: "unheld" } }],
  });
});

test("an unused volume held by a container outside this app is attributed to another owner", async () => {
  const wanted = { ...desired, stores: desired.stores.filter(({ name }) => name !== queueStore) };
  const provider = resetProvider();
  const f = fixture({
    wanted,
    prior: desired,
    provider,
    harness: {
      listVolumes: provider.listVolumes,
      providerOverrides: {
        volumeHolders: (ref) =>
          Effect.succeed(ref.store === queueStore ? [{ id: "foreign-id", name: "someone-else" }] : []),
      },
    },
  });
  await f.seed();
  expect((await Effect.runPromise(runList(f))).unused).toMatchObject({
    observed: true,
    volumes: [{ store: queueStore, usage: { kind: "held", holders: ["someone-else"], heldBy: "other" } }],
  });
});

test.each([
  { holder: "a foreign container", heldBy: "other" },
  { holder: "this app's leftover container", heldBy: "app" },
] as const)(
  "a volume $holder holds alongside a Lando data helper is held by $heldBy",
  async ({ holder, heldBy }) => {
    const wanted = { ...desired, stores: desired.stores.filter(({ name }) => name !== queueStore) };
    const provider = resetProvider();
    const helper = { id: "helper", name: "lando-helper", helper: true as const };
    const f = fixture({
      wanted,
      prior: desired,
      provider,
      harness: {
        listVolumes: provider.listVolumes,
        providerOverrides: {
          volumeHolders: (ref) =>
            ref.store !== queueStore
              ? Effect.succeed([])
              : holder === "a foreign container"
                ? Effect.succeed([helper, { id: "foreign-id", name: "lando-queue-1" }])
                : provider.volumeHolders(ref).pipe(Effect.map((service) => [helper, ...service])),
        },
      },
    });
    await f.seed();
    expect((await Effect.runPromise(runList(f))).unused).toMatchObject({
      observed: true,
      volumes: [
        {
          store: queueStore,
          usage: { kind: "held", holders: ["lando-helper", expect.any(String)], heldBy },
        },
      ],
    });
  },
);

test("owned inventory without a physical identity never authorizes a holder lookup", async () => {
  const provider = resetProvider();
  const wanted = { ...desired, stores: [], services: {} };
  const f = fixture({
    wanted,
    prior: desired,
    provider,
    harness: {
      listVolumes: (filter) =>
        provider
          .listVolumes(filter)
          .pipe(Effect.map((volumes) => volumes.map(({ identity: _identity, ...volume }) => volume))),
      providerOverrides: { volumeHolders: () => Effect.die("volume is not bound to a native identity") },
    },
  });
  await f.seed();
  const result = await Effect.runPromise(runList(f));
  expect(result.unused).toMatchObject({
    observed: true,
    volumes: [
      { store: dbStore, usage: { kind: "unproven" } },
      { store: "web-data", usage: { kind: "unproven" } },
      { store: queueStore, usage: { kind: "unproven" } },
    ],
  });
});

test("an unavailable inventory is distinguishable from a verified empty inventory", async () => {
  const empty = await Effect.runPromise(runList(fixture({ prior: null })));
  const error = new VolumeOperationError({
    providerId: "lando",
    operation: "listVolumes",
    message: "The engine could not enumerate volumes.",
    remediation: "Check the engine.",
  });
  const unavailable = await Effect.runPromise(
    runList(
      fixture({
        harness: {
          listVolumes: (_filter, options) =>
            options?.requireComplete === true ? Effect.fail(error) : Effect.succeed([]),
        },
      }),
    ),
  );
  expect(empty.unused).toEqual({ observed: true, volumes: [] });
  expect(unavailable.unused).toMatchObject({ observed: false });
});

test("desired resolution does not recover managed files", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-storage-list-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      "name: read-only-storage\nservices:\n  web:\n    type: lando\n    image: alpine:3.22\n",
    );
    const f = fixture({ prior: null });
    const dataRoot = join(root, "state");
    const batch = await interruptManagedFileBatch({ appRoot: root, dataRoot });
    const readOnlyLandofile = Layer.provide(layerDefault, Layer.effect(StateStore, StateStore));
    const listed = await Effect.runPromise(
      withDiscoveryCwd(root, listAppStorage()).pipe(
        Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: dataRoot })),
        Effect.provide(readOnlyLandofile),
        Effect.provide(f.layer),
        Effect.result,
      ),
    );
    expect(listed).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ManagedFileTransactionError", reason: "pending-transaction" },
    });
    expect(await Bun.file(batch.path).text()).toBe(beforeBatch);
    expect(await batch.pending()).toMatchObject({ state: "committing" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
