import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTestDataMover } from "@lando/data-mover/testing";
import { writeAppCommandCacheStrict } from "@lando/engine/cache/command-index-writer";
import { scanMissingAppRoots } from "@lando/engine/operations/missing-app-roots";
import { openArtifactBuildResults } from "@lando/engine/services/build-artifact-results";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeLandoPaths } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  type ReclaimableStorageInventory,
  ServiceName,
} from "@lando/sdk/schema";
import {
  DataMover,
  FileSystem,
  PathsService,
  type ProviderRuntimeSnapshot,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Schema } from "effect";
import { missingAppRootsDoctor } from "../../src/cli/commands/doctor-missing-app-roots";

const root = AbsolutePath.make("/apps/gone");
const app = AppId.make("gone");
const providerId = ProviderId.make("test");
const dataRoot = "/doctor-missing-test-data-root";
const pathsLayer = Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: dataRoot, env: {} }));
const dataRootLabels = { [LANDO_DATA_ROOT_LABEL]: dataRoot };
const snapshot = (appRoot = root, cache = false, runtimeObserved = true): ProviderRuntimeSnapshot => ({
  providerId,
  runtimeObservation: { state: runtimeObserved ? "running" : "unobserved" },
  appliedPlans: [],
  services: [
    {
      app,
      appRoot,
      providerId,
      service: ServiceName.make("web"),
      status: "running",
      containerId: "observed-container",
      publications: { status: "unknown" },
      labels: dataRootLabels,
    },
  ],
  volumes: [
    {
      ref: { app, store: "database" },
      labels: dataRootLabels,
      identity: {
        coordinationKey: "key",
        nativeName: "native-data",
        generation: "1",
        ownerRoot: appRoot,
        origin: "created",
      },
    },
    ...(cache
      ? [
          {
            ref: { app, store: "cache" },
            labels: { ...dataRootLabels, "dev.lando.storage-kind": "cache" },
            identity: {
              coordinationKey: "cache",
              nativeName: "native-cache",
              generation: "1",
              ownerRoot: appRoot,
              origin: "created" as const,
            },
          },
        ]
      : []),
  ],
});
const registry = (snapshots: ReadonlyArray<ProviderRuntimeSnapshot>) =>
  makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    observeRuntime: Effect.succeed(snapshots),
  });
const fsLayer = Layer.effect(
  FileSystem,
  Effect.map(FileSystem, (fs) => ({ ...fs, exists: () => Effect.succeed(false) })),
).pipe(Layer.provide(BunFileSystem.layer));
const dataMoverLayer = Layer.succeed(DataMover, makeTestDataMover().service);
const stateLayer = Layer.succeed(StateStore, makeTestStateStore().service);
const runtimeBaseLayer = Layer.mergeAll(
  pathsLayer,
  dataMoverLayer,
  stateLayer,
  PrivateFileAccessService.layer,
);
const baseLayer = Layer.mergeAll(fsLayer, runtimeBaseLayer);
const run = (
  snapshots: ReadonlyArray<ProviderRuntimeSnapshot>,
  redact: (text: string) => string = (text) => text,
) =>
  Effect.runPromise(
    missingAppRootsDoctor(redact).pipe(
      Effect.provide(Layer.mergeAll(baseLayer, Layer.succeed(RuntimeProviderRegistry, registry(snapshots)))),
    ),
  );

test("does not scan without a registry", async () => {
  expect(
    await Effect.runPromise(missingAppRootsDoctor((text) => text).pipe(Effect.provide(baseLayer))),
  ).toEqual([]);
});

test("returns one redacted manual warning when app state cannot be read", async () => {
  // Given an inventory that cannot read provider state.
  const error = new ProviderUnavailableError({
    providerId,
    operation: "observeRuntime",
    message: "Unable to inspect secret-path applied plan state.",
    remediation:
      "Install or start the selected runtime provider and confirm it can perform `observeRuntime`.",
  });
  // When doctor collects missing-root checks.
  const checks = await Effect.runPromise(
    missingAppRootsDoctor((text) => text.replaceAll("secret-path", "[redacted]")).pipe(
      Effect.provide(
        Layer.mergeAll(
          baseLayer,
          Layer.succeed(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({ base: registry([]), observeRuntime: Effect.fail(error) }),
          ),
        ),
      ),
    ),
  );
  // Then the failed scan is a warning, not a doctor failure.
  expect(checks).toEqual([
    {
      name: "missing-app-root-scan",
      subject: "test",
      status: "warn",
      severity: "warn",
      recovery: "manual",
      context: { error: "Unable to inspect [redacted] applied plan state." },
      solutions: [
        {
          kind: "manual",
          description:
            "Lando could not read app state to look for app folders that no longer exist: Unable to inspect [redacted] applied plan state. Fix that problem, then rerun lando doctor.",
        },
      ],
    },
  ]);
});

test("does not observe the runtime without a filesystem", async () => {
  let observed = false;
  const checks = await Effect.runPromise(
    missingAppRootsDoctor((text) => text).pipe(
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          base: registry([]),
          observeRuntime: Effect.sync(() => {
            observed = true;
            return [];
          }),
        }),
      ),
      Effect.provide(runtimeBaseLayer),
    ),
  );
  expect(checks).toEqual([]);
  expect(observed).toBe(false);
});

test("emits one manual warning per root and redacts every context value and solution", async () => {
  const checks = await run(
    [snapshot(), snapshot(AbsolutePath.make("/apps/second"))],
    (text) => `redacted(${text})`,
  );
  expect(checks).toHaveLength(2);
  expect(checks[0]).toMatchObject({
    name: "missing-app-root",
    subject: "redacted(/apps/gone)",
    status: "warn",
    severity: "warn",
    recovery: "manual",
    context: {
      appRoot: "redacted(/apps/gone)",
      apps: ["redacted(gone)"],
      providers: ["redacted(test)"],
      appliedState: "redacted(false)",
      runtimeObserved: "redacted(true)",
      containers: ["redacted(gone/web)"],
      dataVolumes: ["redacted(native-data)"],
    },
  });
  expect(checks[0]?.context).not.toHaveProperty("cacheVolumes");
  expect(checks[0]?.solutions[0]).toMatchObject({
    kind: "manual",
    command: "redacted(lando apps:gc --prune --volumes)",
  });
  expect(checks[0]?.solutions[0]?.description).toMatch(/^redacted\(/);
});

test.each([false, true])("purges caches only when cache volumes were observed: %s", async (cache) => {
  const checks = await run([snapshot(root, cache)]);
  expect(checks[0]?.solutions[0]?.command).toBe(
    `lando apps:gc --prune --volumes${cache ? " --purge-caches" : ""}`,
  );
});

test.each(["/apps/space name", "/apps/a;$(touch nope)", "/apps/it's gone"])(
  "uses the shared command without interpolating root %s into shell input",
  async (path) => {
    const checks = await run([snapshot(AbsolutePath.make(path))]);
    const command = checks[0]?.solutions[0]?.command;
    expect(command).toBe("lando apps:gc --prune --volumes");
    expect(command).not.toContain(`--root ${path} `);
  },
);

test.each([false, true])(
  "explains moved-folder and data choices, with incomplete-runtime guidance only when needed: %s",
  async (runtimeObserved) => {
    const checks = await run([snapshot(root, false, runtimeObserved)]);
    const description = checks[0]?.solutions[0]?.description ?? "";
    expect(description).toContain("move it back");
    expect(description).toContain("--volumes");
    const guidance =
      " Its runtime was not observed, so containers and volumes may be missing from this list.";
    expect(description.endsWith(guidance)).toBe(!runtimeObserved);
    expect(description).not.toContain("lando setup");
  },
);

test.each([false, true])(
  "missing-root journal remediation respects prepared targets: %s",
  async (prepared) => {
    const store = makeTestStateStore();
    const key = `${sha256Hex(JSON.stringify(JSON.stringify(["user", root])))}.json`;
    const bucket = await Effect.runPromise(
      store.service.open({
        root: "userData",
        namespace: "accelerated-starts",
        key,
        schema: Schema.Unknown,
        version: 2,
      }),
    );
    await Effect.runPromise(
      bucket.set({
        attemptId: "attempt-1",
        appId: app,
        appRoot: root,
        providerId,
        engineId: "mutagen",
        mountPlanDigest: "mounts",
        phase: "apply-intent",
        sessions: [{ name: "web/app-mount", specDigest: "session" }],
        targets: [
          { service: "web", mountKey: "app-mount", volumeName: "app-sync", helperSpecDigest: "helper" },
        ],
      }),
    );
    const corruptKey = `${"b".repeat(64)}.json`;
    const corrupt = await Effect.runPromise(
      store.service.open({
        root: "userData",
        namespace: "accelerated-starts",
        key: corruptKey,
        schema: Schema.Unknown,
        version: 2,
      }),
    );
    await Effect.runPromise(corrupt.set({ broken: true }));
    const checks = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem;
        return yield* missingAppRootsDoctor((value) => value).pipe(
          Effect.provideService(FileSystem, {
            ...fs,
            exists: () => Effect.succeed(false),
            readDir: () => Effect.succeed([corruptKey, key]),
          }),
          Effect.provideService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              base: registry([snapshot(), snapshot(AbsolutePath.make("/apps/second"), true)]),
              select: () =>
                Effect.succeed({
                  ...TestRuntimeProvider,
                  capabilities: {
                    ...TestRuntimeProvider.capabilities,
                    ...(prepared ? { fileSyncTargets: "prepared-volume" as const } : {}),
                  },
                }),
            }),
          ),
          Effect.provide(store.layer),
          Effect.provide(pathsLayer),
          Effect.provide(dataMoverLayer),
          Effect.provide(PrivateFileAccessService.layer),
        );
      }).pipe(Effect.provide(BunFileSystem.layer)),
    );
    expect(checks).toHaveLength(2);
    expect(checks[0]?.context).toMatchObject({
      attempts: ["attempt-1"],
      phases: ["apply-intent"],
      engines: ["mutagen"],
      sessions: ["web/app-mount"],
      targets: ["app-sync"],
    });
    expect(checks.map((check) => check.solutions[0]?.command)).toEqual([
      `lando apps:gc --prune${prepared ? "" : " --volumes"} --purge-caches`,
      `lando apps:gc --prune${prepared ? "" : " --volumes"} --purge-caches`,
    ]);
    if (prepared) expect(checks[0]?.solutions[0]?.description).toContain("cannot remove");
    expect(await Effect.runPromise(corrupt.get)).toEqual({ broken: true });
  },
);

const orphanRun = (
  options: {
    readonly listDataRootResources?: NonNullable<RuntimeProviderShape["listDataRootResources"]>;
    readonly redact?: (text: string) => string;
  } = {},
) => {
  const base = makeTestRuntimeProvider();
  const selected: RuntimeProviderShape = {
    ...base,
    id: providerId,
    engineIdentity: { fingerprint: "doctor-engine", endpoint: "/run/podman.sock" },
    ...(options.listDataRootResources === undefined
      ? {}
      : { listDataRootResources: options.listDataRootResources }),
  };
  const snapshots: ReadonlyArray<ProviderRuntimeSnapshot> = [
    {
      providerId,
      runtimeObservation: { state: "running" },
      appliedPlans: [],
      services: [],
      volumes: [],
    },
  ];
  const orphanRegistry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    observeRuntime: Effect.succeed(snapshots),
    select: () => Effect.succeed(selected),
  });
  return Effect.runPromise(
    missingAppRootsDoctor(options.redact ?? ((text) => text)).pipe(
      Effect.provide(Layer.mergeAll(baseLayer, Layer.succeed(RuntimeProviderRegistry, orphanRegistry))),
    ),
  );
};

test("reports one orphaned-data-root finding with its approve command", async () => {
  const base = await mkdtemp(join(tmpdir(), "lando-doctor-orphan-"));
  try {
    const dataRoot = join(base, "root");
    await mkdir(dataRoot);
    await rm(dataRoot, { recursive: true });
    const checks = await orphanRun({
      listDataRootResources: Effect.succeed([
        {
          kind: "container" as const,
          id: "c1",
          name: "orphan-web",
          dataRoot,
          app: "orphan",
          service: "web",
          running: true,
        },
        { kind: "network" as const, id: "n1", name: "lando_orphan", dataRoot },
      ]),
    });
    const orphanChecks = checks.filter((check) => check.name === "orphaned-data-root");
    expect(orphanChecks).toHaveLength(1);
    expect(orphanChecks[0]).toMatchObject({
      name: "orphaned-data-root",
      subject: dataRoot,
      status: "warn",
      severity: "warn",
      recovery: "manual",
      context: {
        provider: "test",
        endpoint: "/run/podman.sock",
        containers: ["orphan-web"],
        networks: ["lando_orphan"],
      },
    });
    expect(orphanChecks[0]?.solutions[0]).toMatchObject({
      kind: "manual",
      description:
        "Containers and networks left by a Lando data root that no longer exists. Review them with lando apps:gc; this command removes only this root's leftovers and keeps named volumes.",
    });
    expect(orphanChecks[0]?.solutions[0]?.command).toMatch(
      /^lando apps:gc --prune --approve v1:[0-9a-f]{32}$/u,
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("reports a redacted orphaned-data-root-scan finding when the provider scan fails", async () => {
  const checks = await orphanRun({
    listDataRootResources: Effect.fail(
      new ProviderUnavailableError({
        providerId,
        operation: "listDataRootResources",
        message: "cannot list secret-path",
        remediation: "Repair secret-path.",
      }),
    ),
    redact: (text) => text.replaceAll("secret-path", "[redacted]"),
  });
  const failed = checks.filter((check) => check.name === "orphaned-data-root-scan");
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatchObject({
    name: "orphaned-data-root-scan",
    subject: "test",
    status: "warn",
    severity: "warn",
    recovery: "manual",
    context: { error: "cannot list [redacted]" },
  });
  expect(failed[0]?.solutions[0]?.description).toContain("[redacted]");
});

test("reports no orphan findings when the scan finds no labeled resources", async () => {
  const checks = await orphanRun();
  expect(
    checks.filter((check) => check.name === "orphaned-data-root" || check.name === "orphaned-data-root-scan"),
  ).toEqual([]);
});

const reclaimableRun = async (
  options: {
    readonly runtimeObserved?: boolean;
    readonly inventory?: ReclaimableStorageInventory;
    readonly onInspect?: () => void;
    readonly corruptBuildIndex?: boolean;
  } = {},
) => {
  const store = makeTestStateStore();
  if (options.corruptBuildIndex === true) {
    const bucket = await Effect.runPromise(openArtifactBuildResults(store.service));
    await Effect.runPromise(store.writeRaw(bucket.path, "not a valid state frame"));
  }
  const base = makeTestRuntimeProvider();
  const engineIdentity = { fingerprint: "fp", endpoint: "/run/podman.sock" };
  const selected: RuntimeProviderShape = {
    ...base,
    id: providerId,
    engineIdentity,
    capabilities: { ...base.capabilities, privateStorageReclaim: true },
    inspectReclaimableStorage: () =>
      Effect.sync(() => {
        options.onInspect?.();
        return (
          options.inventory ?? {
            placement: "verified" as const,
            engine: engineIdentity,
            counts: { anonymousVolume: 2, danglingImage: 3 },
            reportOnlyVolumes: ["legacy"],
          }
        );
      }),
    removeReclaimableStorage: () => Effect.die("doctor must not remove runtime storage"),
  };
  const snapshots: ReadonlyArray<ProviderRuntimeSnapshot> =
    options.runtimeObserved === false
      ? []
      : [
          {
            providerId,
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            services: [],
            volumes: [],
          },
        ];
  const reclaimRegistry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    observeRuntime: Effect.succeed(snapshots),
    select: () => Effect.succeed(selected),
  });
  return Effect.runPromise(
    missingAppRootsDoctor((text) => text).pipe(
      Effect.provide(
        Layer.mergeAll(
          fsLayer,
          pathsLayer,
          dataMoverLayer,
          PrivateFileAccessService.layer,
          Layer.succeed(StateStore, store.service),
          Layer.succeed(RuntimeProviderRegistry, reclaimRegistry),
        ),
      ),
    ),
  );
};

test("reports one reclaimable-runtime-storage warning from a summary inventory", async () => {
  let inspections = 0;
  const checks = await reclaimableRun({ onInspect: () => (inspections += 1) });
  const reclaimable = checks.filter((check) => check.name === "reclaimable-runtime-storage");
  expect(reclaimable).toHaveLength(1);
  expect(reclaimable[0]).toMatchObject({
    name: "reclaimable-runtime-storage",
    subject: "test",
    status: "warn",
    severity: "warn",
    recovery: "manual",
    context: {
      provider: "test",
      endpoint: "/run/podman.sock",
      anonymousVolumes: "2",
      danglingImages: "3",
      reportOnlyVolumes: ["legacy"],
    },
  });
  expect(reclaimable[0]?.solutions[0]).toMatchObject({
    kind: "manual",
    command: "lando apps:gc",
  });
  expect(inspections).toBe(1);
});

test("does not count untagged images when build protections cannot be read", async () => {
  const checks = await reclaimableRun({
    corruptBuildIndex: true,
    inventory: {
      placement: "verified",
      engine: { fingerprint: "fp", endpoint: "/run/podman.sock" },
      counts: { anonymousVolume: 2, danglingImage: 3 },
      reportOnlyVolumes: ["legacy"],
      items: [
        { kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 10 },
        { kind: "untagged-image", id: "leaf", name: "leaf", sizeBytes: 20 },
      ],
    },
  });
  const reclaimable = checks.filter((check) => check.name === "reclaimable-runtime-storage");
  expect(reclaimable).toHaveLength(1);
  expect(reclaimable[0]).toMatchObject({
    context: {
      anonymousVolumes: "2",
      danglingImages: "0",
    },
  });
  const message = reclaimable[0]?.context.message;
  if (typeof message !== "string" || message.length === 0) throw new Error("Expected protection diagnostic");
  expect(reclaimable[0]?.solutions[0]?.description).toContain(message);
});

test("does not inspect private runtime storage when the runtime was not observed", async () => {
  let inspections = 0;
  const checks = await reclaimableRun({
    runtimeObserved: false,
    onInspect: () => (inspections += 1),
  });
  expect(inspections).toBe(0);
  expect(checks.filter((check) => check.name === "reclaimable-runtime-storage")).toEqual([]);
});

test("stays quiet about a deleted folder that left only app caches, which apps:gc still lists", async () => {
  const base = await mkdtemp(join(tmpdir(), "lando-doctor-app-caches-"));
  try {
    const paths = makeLandoPaths({
      userDataRoot: join(base, "data"),
      userCacheRoot: join(base, "cache"),
      env: {},
    });
    const appRoot = join(base, "app");
    await Bun.write(join(appRoot, ".lando.yml"), "name: gone\nruntime: 4\n");
    const { checks, candidates } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* writeAppCommandCacheStrict({ cwd: appRoot, landofile: { name: "gone" }, entries: [] });
        yield* Effect.promise(() => rm(appRoot, { recursive: true }));
        const { candidates } = yield* scanMissingAppRoots();
        return { checks: yield* missingAppRootsDoctor((text) => text), candidates };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            baseLayer,
            Layer.succeed(PathsService, paths),
            Layer.succeed(RuntimeProviderRegistry, registry([])),
          ),
        ),
      ),
    );
    expect(candidates).toMatchObject([{ root: appRoot, appCaches: true }]);
    expect(checks).toEqual([]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
