import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  ProviderId,
  ServiceName,
  appIdentityKey,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import {
  makeAppliedAppPlanFixture,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Layer, Schema } from "effect";
import { pendingStartBucketSpec } from "../../src/operations/accelerated-start-record.ts";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import {
  OrphanScan,
  OrphanedDataRoot,
  orphanedRootsOf,
  reclaimOrphanedRoot,
  scanOrphanedDataRoots,
} from "../../src/operations/orphaned-data-roots.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

const providerId = ProviderId.make("lando");
const engine = { fingerprint: "engine-fp", endpoint: "/run/podman.sock" };

const withTemp = async <A>(run: (base: string) => Promise<A>): Promise<A> => {
  const base = await mkdtemp(join(tmpdir(), "lando-orphaned-roots-"));
  try {
    return await run(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
};

const orphanPlan = (base: string, dataRoot: string, service = "web") => {
  const appRoot = join(base, `app-root-${service}`);
  const plan = makeExecutableAppPlanFixture({
    id: AppId.make(`orphan-${service}`),
    name: `orphan-${service}`,
    slug: `orphan-${service}`,
    root: AbsolutePath.make(appRoot),
    provider: providerId,
    identity: {
      appRoot: AbsolutePath.make(appRoot),
      dataRoot: AbsolutePath.make(dataRoot),
      ownerKey: appIdentityKey("owner", appRoot),
    },
    services: {
      [ServiceName.make(service)]: makeServicePlanFixture({
        name: ServiceName.make(service),
        type: "node",
        provider: providerId,
        command: ["true"],
      }),
    },
  });
  return plan;
};

const providerWith = (
  options: {
    readonly dataRootResources?: boolean;
    readonly endpoint?: string;
    readonly listFail?: ProviderUnavailableError;
    readonly onList?: () => void;
  } = {},
) => {
  const base = makeTestRuntimeProvider();
  const { dataRootResources: _drop, ...capabilities } = base.capabilities;
  const list = base.listDataRootResources;
  const provider: RuntimeProviderShape = {
    ...base,
    id: providerId,
    capabilities:
      options.dataRootResources === false
        ? { ...capabilities }
        : { ...base.capabilities, dataRootResources: true },
    ...(options.endpoint === undefined
      ? {}
      : { engineIdentity: { fingerprint: "engine-fp", endpoint: options.endpoint } }),
    ...(options.listFail !== undefined
      ? { listDataRootResources: Effect.fail(options.listFail) }
      : list === undefined
        ? {}
        : {
            listDataRootResources: list.pipe(Effect.tap(() => Effect.sync(() => options.onList?.()))),
          }),
  };
  return provider;
};

const apply = (provider: RuntimeProviderShape, plan: ReturnType<typeof orphanPlan>) =>
  Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));

const scanLayer = (
  provider: RuntimeProviderShape,
  paths: ReturnType<typeof makeLandoPaths>,
  select: () => Effect.Effect<RuntimeProviderShape, never> = () => Effect.succeed(provider),
) =>
  Layer.mergeAll(
    Layer.succeed(PathsService, paths),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make(provider.id)]),
        select,
      }),
    ),
  );

const scan = (
  provider: RuntimeProviderShape,
  paths: ReturnType<typeof makeLandoPaths>,
  observed = true,
  select?: () => Effect.Effect<RuntimeProviderShape, never>,
) =>
  Effect.runPromise(
    scanOrphanedDataRoots([{ providerId: ProviderId.make(provider.id), runtimeObserved: observed }]).pipe(
      Effect.provide(scanLayer(provider, paths, select)),
    ),
  );

test("reports a missing root with its containers, stable token, and approve command", async () => {
  await withTemp(async (base) => {
    const root = join(base, "deleted-root");
    await mkdir(root);
    const provider = providerWith({ endpoint: engine.endpoint });
    await apply(provider, orphanPlan(base, root));
    await rm(root, { recursive: true });
    const paths = makeLandoPaths({ userDataRoot: join(base, "own-data-root"), platform: "linux" });

    const first = await scan(provider, paths);
    const second = await scan(provider, paths);

    expect(first.scans).toEqual([{ provider: providerId, status: "scanned", endpoint: engine.endpoint }]);
    expect(first.rows).toHaveLength(1);
    const row = first.rows[0];
    expect(row).toMatchObject({
      dataRoot: root,
      provider: providerId,
      engine,
    });
    expect(row?.containers).toHaveLength(1);
    expect(row?.containers[0]).toMatchObject({ name: "lando-orphan-web--web", running: true });
    expect(row?.networks).toEqual([]);
    expect(row?.approval).toMatch(/^v1:[0-9a-f]{32}$/u);
    expect(row?.approveCommand).toBe(`lando apps:gc --prune --approve ${row?.approval}`);
    expect(second.rows[0]?.approval).toBe(row?.approval);
    expect(() => Schema.decodeUnknownSync(OrphanedDataRoot)(row)).not.toThrow();
  });
});

test("keeps existing roots and the installation's own data root out of rows", async () => {
  await withTemp(async (base) => {
    const existing = join(base, "existing-root");
    await mkdir(existing);
    const provider = providerWith({ endpoint: engine.endpoint });
    await apply(provider, orphanPlan(base, existing, "web"));
    await apply(provider, orphanPlan(base, existing, "own"));
    const paths = makeLandoPaths({ userDataRoot: existing, platform: "linux" });

    const result = await scan(provider, paths);

    expect(result.rows).toEqual([]);
  });
});

test("reports a non-local endpoint, absent runtime, or missing capability without listing", async () => {
  await withTemp(async (base) => {
    const root = join(base, "deleted-root");
    await mkdir(root);
    const paths = makeLandoPaths({ userDataRoot: join(base, "own"), platform: "linux" });

    let listed = 0;
    const remote = providerWith({
      endpoint: "tcp://host:2375",
      onList: () => {
        listed += 1;
      },
    });
    await apply(remote, orphanPlan(base, root));
    await rm(root, { recursive: true });
    expect((await scan(remote, paths)).scans).toEqual([
      { provider: providerId, status: "skipped", reason: "engine-not-local", endpoint: "tcp://host:2375" },
    ]);
    expect(listed).toBe(0);

    let selected = 0;
    const notRunning = providerWith({ endpoint: engine.endpoint });
    expect(
      (
        await scan(notRunning, paths, false, () => {
          selected += 1;
          return Effect.succeed(notRunning);
        })
      ).scans,
    ).toEqual([{ provider: providerId, status: "skipped", reason: "runtime-not-running" }]);
    expect(selected).toBe(0);

    const unsupported = providerWith({ endpoint: engine.endpoint, dataRootResources: false });
    expect((await scan(unsupported, paths)).scans).toEqual([
      { provider: providerId, status: "skipped", reason: "unsupported", endpoint: engine.endpoint },
    ]);
  });
});

test("skips a provider whose observation failed without selecting it", async () => {
  await withTemp(async (base) => {
    const paths = makeLandoPaths({ userDataRoot: join(base, "own"), platform: "linux" });
    const provider = providerWith({ endpoint: engine.endpoint });
    let selected = 0;
    const result = await Effect.runPromise(
      scanOrphanedDataRoots([
        { providerId, runtimeObserved: false, errorTag: "ProviderLandoConflictError" },
      ]).pipe(
        Effect.provide(
          scanLayer(provider, paths, () => {
            selected += 1;
            return Effect.succeed(provider);
          }),
        ),
      ),
    );
    expect(result.scans).toEqual([{ provider: providerId, status: "skipped", reason: "observation-failed" }]);
    expect(selected).toBe(0);
  });
});

test("isolates a failed select or list while another provider still reports rows", async () => {
  await withTemp(async (base) => {
    const root = join(base, "deleted-root");
    await mkdir(root);
    const paths = makeLandoPaths({ userDataRoot: join(base, "own"), platform: "linux" });
    const healthy = providerWith({ endpoint: engine.endpoint });
    await apply(healthy, orphanPlan(base, root));
    await rm(root, { recursive: true });
    const brokenId = ProviderId.make("broken");
    const broken: RuntimeProviderShape = {
      ...providerWith({
        endpoint: engine.endpoint,
        listFail: new ProviderUnavailableError({
          providerId: brokenId,
          operation: "listDataRootResources",
          message: "engine refused list",
          remediation: "Check the engine.",
        }),
      }),
      id: brokenId,
    };
    const otherId = ProviderId.make("other");

    const result = await Effect.runPromise(
      scanOrphanedDataRoots([
        { providerId: otherId, runtimeObserved: true },
        { providerId: brokenId, runtimeObserved: true },
        { providerId, runtimeObserved: true },
      ]).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(PathsService, paths),
            Layer.succeed(
              RuntimeProviderRegistry,
              makeTestRuntimeProviderRegistry({
                list: Effect.succeed([otherId, brokenId, providerId]),
                select: (target) => {
                  const id = typeof target === "string" ? target : target?.id;
                  if (id === otherId)
                    return Effect.fail(
                      new ProviderUnavailableError({
                        providerId: otherId,
                        operation: "select",
                        message: "provider unavailable",
                        remediation: "Install the provider.",
                      }),
                    );
                  return Effect.succeed(id === brokenId ? broken : healthy);
                },
              }),
            ),
          ),
        ),
      ),
    );

    expect(result.rows).toHaveLength(1);
    expect(result.scans).toMatchObject([
      {
        provider: otherId,
        status: "failed",
        errorTag: "ProviderUnavailableError",
        message: "provider unavailable",
      },
      {
        provider: brokenId,
        status: "failed",
        errorTag: "ProviderUnavailableError",
        message: "engine refused list",
      },
      { provider: providerId, status: "scanned", endpoint: engine.endpoint },
    ]);
    expect(result.scans.every((scan) => Schema.is(OrphanScan)(scan))).toBe(true);
  });
});

test("reclaims containers and retains a root that exists again", async () => {
  await withTemp(async (base) => {
    const root = join(base, "deleted-root");
    await mkdir(root);
    const provider = providerWith({ endpoint: engine.endpoint });
    const plan = orphanPlan(base, root);
    await apply(provider, plan);
    await rm(root, { recursive: true });
    const paths = makeLandoPaths({ userDataRoot: join(base, "own"), platform: "linux" });
    const resourcesOf = async () => {
      if (provider.listDataRootResources === undefined) throw new Error("Expected listDataRootResources");
      const listed = await Effect.runPromise(
        orphanedRootsOf(
          { list: provider.listDataRootResources },
          { ownDataRoot: paths.roots.userDataRoot, endpoint: engine.endpoint, platform: paths.platform },
        ),
      );
      return listed.flatMap((group) =>
        group.resources.map((resource) => ({ ...resource, dataRoot: group.dataRoot })),
      );
    };
    if (provider.removeDataRootResource === undefined) throw new Error("Expected removeDataRootResource");
    const port = { remove: provider.removeDataRootResource };
    const reclaimed = await Effect.runPromise(reclaimOrphanedRoot(port, await resourcesOf(), paths.platform));
    expect(reclaimed.outcome).toBe("reclaimed");
    expect(reclaimed.resources[0]).toMatchObject({ kind: "container", outcome: "removed" });
    if (provider.listDataRootResources === undefined) throw new Error("Expected listDataRootResources");
    expect(await Effect.runPromise(provider.listDataRootResources)).toEqual([]);

    await apply(provider, orphanPlan(base, root, "worker"));
    const resources = await resourcesOf();
    await mkdir(root, { recursive: true });
    const retained = await Effect.runPromise(reclaimOrphanedRoot(port, resources, paths.platform));
    expect(retained.outcome).toBe("retained");
    expect(retained.reason).toBe("The data root exists again.");
    expect(await Effect.runPromise(provider.listDataRootResources)).toHaveLength(1);
  });
});

const missingPlan = (base: string): AppliedAppPlan => {
  const root = AbsolutePath.make(join(base, "missing-app-root"));
  return makeAppliedAppPlanFixture({
    ...appliedPlanRecord(orphanPlan(base, join(base, "unused-root"))),
    id: AppId.make("missing"),
    name: "missing",
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    services: {},
    routes: [],
    fileSync: [],
    primaryService: undefined,
  });
};

const prepareFixture = async (
  base: string,
  selectProvider: (provider: RuntimeProviderShape) => RuntimeProviderShape = (provider) => provider,
) => {
  const root = join(base, "orphan-root");
  await mkdir(root);
  const harness = makeHarness();
  const paths = makeLandoPaths({
    userDataRoot: harness.userDataRoot,
    userCacheRoot: join(harness.userDataRoot, "cache"),
    platform: "linux",
  });
  const missing = missingPlan(base);
  let plans = [missing];
  const destroyed: string[] = [];
  const baseProvider = providerWith({ endpoint: engine.endpoint });
  const provider: RuntimeProviderShape = {
    ...baseProvider,
    getStatus: Effect.succeed({ state: "running" as const }),
    ensureReady: Effect.void,
    bringDown: (target) =>
      Effect.sync(() => {
        destroyed.push(String(target.app));
        plans = plans.filter((plan) => plan.id !== target.app);
        return {
          kind: "removed" as const,
          containers: [],
          volumesRemoved: { data: 0, cache: 0 },
        };
      }),
  };
  await apply(provider, orphanPlan(base, root));
  await rm(root, { recursive: true });
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    select: () => Effect.sync(() => selectProvider(provider)),
    appliedPlansFor: (appRoot) => Effect.sync(() => plans.filter((plan) => plan.root === appRoot)),
    appliedState: (appRoot) =>
      Effect.sync(() => {
        const plan = plans.find((entry) => entry.root === appRoot);
        return plan === undefined ? { kind: "absent" as const } : { kind: "applied" as const, plan };
      }),
    observeRuntime: Effect.sync(() => [
      {
        providerId,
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
    BunFileSystem.layer,
    Layer.succeed(RuntimeProviderRegistry, registry),
  );
  return {
    layer,
    paths,
    root,
    base,
    missing,
    destroyed,
    provider,
  };
};

test("prune skips data-root resources when the running managed engine has no verified identity", async () => {
  await withTemp(async (base) => {
    let verified = true;
    const f = await prepareFixture(base, (provider) => {
      if (verified) return provider;
      const { engineIdentity: _identity, ...unverified } = provider;
      return {
        ...unverified,
        listDataRootResources: Effect.die("Cannot list data-root resources without engine identity"),
        removeDataRootResource: () =>
          Effect.die("Cannot reclaim data-root resources without engine identity"),
      };
    });
    const preview = await Effect.runPromise(
      prepareAppsGc({}, { prune: false, orphansConfirmed: false }).pipe(Effect.provide(f.layer)),
    );
    const approval = preview.report.orphanedDataRoots[0]?.approval;
    if (approval === undefined) throw new Error("Expected an orphan row");

    verified = false;
    const prepared = await Effect.runPromise(
      prepareAppsGc({}, { prune: true, approved: [approval], orphansConfirmed: false }).pipe(
        Effect.provide(f.layer),
      ),
    );
    const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));

    expect(prepared.report.orphanScans).toEqual([
      { provider: providerId, status: "skipped", reason: "engine-not-local" },
    ]);
    expect(prepared.report.orphanedDataRoots).toEqual([]);
    expect(result.orphans).toEqual([]);
    expect(result.unmatchedApprovals).toEqual([approval]);
  });
});

test("prune retains data-root resources when the engine changes at the same endpoint after confirmation", async () => {
  await withTemp(async (base) => {
    let fingerprint = engine.fingerprint;
    const f = await prepareFixture(base, (provider) => ({
      ...provider,
      engineIdentity: { ...engine, fingerprint },
      removeDataRootResource: () => Effect.die("A replacement engine must not inherit approval"),
    }));
    const prepared = await Effect.runPromise(
      prepareAppsGc({}, { prune: true, orphansConfirmed: true }).pipe(Effect.provide(f.layer)),
    );
    const row = prepared.report.orphanedDataRoots[0];
    if (row === undefined) throw new Error("Expected an orphan row");
    const list = f.provider.listDataRootResources;
    if (list === undefined) throw new Error("Expected listDataRootResources");
    const resources = await Effect.runPromise(list);
    expect(resources).toHaveLength(1);

    fingerprint = "replacement-engine-fp";
    const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));

    expect(result.orphans).toMatchObject([
      { dataRoot: f.root, provider: providerId, approval: row.approval, outcome: "retained", resources: [] },
    ]);
    expect(await Effect.runPromise(list)).toEqual(resources);
  });
});

test("prune keeps orphan rows unapproved under --yes and prunes missing roots only", async () => {
  await withTemp(async (base) => {
    const f = await prepareFixture(base);
    const prepared = await Effect.runPromise(
      prepareAppsGc({ yes: true }, { prune: true, orphansConfirmed: false }).pipe(Effect.provide(f.layer)),
    );
    const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
    expect(result.orphans).toEqual([]);
    expect(result.orphanedDataRoots).toHaveLength(1);
    expect(f.destroyed).toEqual(["missing"]);
    const list = f.provider.listDataRootResources;
    if (list === undefined) throw new Error("Expected listDataRootResources");
    expect(await Effect.runPromise(list)).toHaveLength(1);
  });
});

test("prune reclaims orphan rows after the interactive confirmation", async () => {
  await withTemp(async (base) => {
    const f = await prepareFixture(base);
    const prepared = await Effect.runPromise(
      prepareAppsGc({}, { prune: true, orphansConfirmed: true }).pipe(Effect.provide(f.layer)),
    );
    const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
    expect(result.orphans).toMatchObject([
      { dataRoot: f.root, provider: providerId, outcome: "reclaimed", resources: [{ outcome: "removed" }] },
    ]);
    expect(result.orphanedDataRoots).toEqual([]);
    expect(f.destroyed).toEqual(["missing"]);
    const list = f.provider.listDataRootResources;
    if (list === undefined) throw new Error("Expected listDataRootResources");
    expect(await Effect.runPromise(list)).toEqual([]);
  });
});

test("prune with --approve removes only the approved orphan row and leaves missing app roots", async () => {
  await withTemp(async (base) => {
    const f = await prepareFixture(base);
    const prepared = await Effect.runPromise(
      prepareAppsGc({}, { prune: true, orphansConfirmed: false }).pipe(Effect.provide(f.layer)),
    );
    const approval = prepared.report.orphanedDataRoots[0]?.approval;
    if (approval === undefined) throw new Error("Expected an orphan row");
    const approved = await Effect.runPromise(
      prepareAppsGc({}, { prune: true, approved: [approval], orphansConfirmed: false }).pipe(
        Effect.provide(f.layer),
      ),
    );
    const result = await Effect.runPromise(approved.prune.pipe(Effect.provide(f.layer)));
    expect(result.orphans).toHaveLength(1);
    expect(result.orphans[0]?.outcome).toBe("reclaimed");
    expect(result.orphanedDataRoots).toEqual([]);
    expect(f.destroyed).toEqual([]);
  });
});

test("prune retains a row whose root reappears or whose token no longer matches", async () => {
  await withTemp(async (base) => {
    const f = await prepareFixture(base);
    const prepared = await Effect.runPromise(
      prepareAppsGc({}, { prune: true, orphansConfirmed: true }).pipe(Effect.provide(f.layer)),
    );
    await mkdir(f.root, { recursive: true });
    const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
    expect(result.orphans[0]).toMatchObject({
      outcome: "retained",
      reason: "The data root exists again.",
    });
    const list = f.provider.listDataRootResources;
    if (list === undefined) throw new Error("Expected listDataRootResources");
    expect(await Effect.runPromise(list)).toHaveLength(1);
  });
  await withTemp(async (base) => {
    const f = await prepareFixture(base);
    const prepared = await Effect.runPromise(
      prepareAppsGc({}, { prune: true, orphansConfirmed: true }).pipe(Effect.provide(f.layer)),
    );
    await apply(f.provider, orphanPlan(base, f.root, "worker"));
    const result = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
    expect(result.orphans[0]).toMatchObject({
      outcome: "retained",
      reason: "Evidence changed after confirmation; run apps:gc again.",
    });
  });
});

test("prune reports an unknown approval token and still reclaims the matching row", async () => {
  await withTemp(async (base) => {
    const f = await prepareFixture(base);
    const prepared = await Effect.runPromise(
      prepareAppsGc({}, { prune: true, orphansConfirmed: true }).pipe(Effect.provide(f.layer)),
    );
    const approval = prepared.report.orphanedDataRoots[0]?.approval;
    if (approval === undefined) throw new Error("Expected an orphan row");
    const unknown = `v1:${"0".repeat(32)}`;
    const approved = await Effect.runPromise(
      prepareAppsGc({}, { prune: true, approved: [unknown, approval], orphansConfirmed: false }).pipe(
        Effect.provide(f.layer),
      ),
    );
    const result = await Effect.runPromise(approved.prune.pipe(Effect.provide(f.layer)));
    expect(result.unmatchedApprovals).toEqual([unknown]);
    expect(result.orphans).toMatchObject([{ approval, outcome: "reclaimed" }]);
  });
});

test("prune with --approve does not sweep completed accelerated-start journals", async () => {
  await withTemp(async (base) => {
    const f = await prepareFixture(base);
    const layer = Layer.merge(f.layer, DiskStateStore.layerAt(f.paths.roots));
    const journalKey = `${"a".repeat(64)}.json`;
    const prepared = await Effect.runPromise(
      prepareAppsGc({}, { prune: true, orphansConfirmed: true }).pipe(Effect.provide(layer)),
    );
    const approval = prepared.report.orphanedDataRoots[0]?.approval;
    if (approval === undefined) throw new Error("Expected an orphan row");
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StateStore;
        const bucket = yield* store.open(pendingStartBucketSpec(journalKey));
        yield* bucket.set({
          attemptId: "attempt",
          appId: "missing",
          appRoot: String(f.missing.root),
          providerId: String(providerId),
          engineId: "mutagen",
          mountPlanDigest: "digest",
          phase: "completed",
          targets: [],
          sessions: [],
        });
      }).pipe(Effect.provide(layer)),
    );
    const approved = await Effect.runPromise(
      prepareAppsGc({}, { prune: true, approved: [approval], orphansConfirmed: false }).pipe(
        Effect.provide(layer),
      ),
    );
    const result = await Effect.runPromise(approved.prune.pipe(Effect.provide(layer)));
    expect(result.completedJournalsRemoved).toBe(0);
    const kept = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StateStore;
        const bucket = yield* store.open(pendingStartBucketSpec(journalKey));
        return yield* bucket.get;
      }).pipe(Effect.provide(layer)),
    );
    expect(kept).toMatchObject({ phase: "completed" });
    expect(f.destroyed).toEqual([]);

    const withRootConsent = await Effect.runPromise(
      prepareAppsGc({ yes: true }, { prune: true, orphansConfirmed: false }).pipe(Effect.provide(layer)),
    );
    const swept = await Effect.runPromise(withRootConsent.prune.pipe(Effect.provide(layer)));
    expect(swept.completedJournalsRemoved).toBe(1);
  });
});
