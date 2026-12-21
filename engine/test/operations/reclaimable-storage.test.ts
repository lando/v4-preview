import { expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTestDataMover } from "@lando/data-mover/testing";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type DataRootResource,
  type EngineIdentity,
  ProviderId,
  type ReclaimableStorageItem,
  ServiceName,
  type SnapshotInfo,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  DataMover,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { encodeFrame } from "@lando/state-store/codec";
import { makeStateStore } from "@lando/state-store/service";
import { DateTime, Effect, Layer, Result } from "effect";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import {
  inspectReclaimableRuntimeStorage,
  prepareReclaimableRuntimeStorage,
  reclaimPreparedRuntimeStorage,
} from "../../src/operations/reclaimable-storage.ts";
import * as ReclaimableStorageProtection from "../../src/operations/reclaimable-storage-protection.ts";
import { readReclaimableImageProtections } from "../../src/operations/reclaimable-storage-protection.ts";
import * as BuildArtifactLock from "../../src/services/build-artifact-lock.ts";
import {
  type ArtifactBuildClaim,
  type ArtifactBuildResult,
  openArtifactBuildResults,
} from "../../src/services/build-artifact-results.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

const providerId = ProviderId.make("lando");
const engine: EngineIdentity = { fingerprint: "engine-fingerprint", endpoint: "/run/podman.sock" };

const makeFixture = (
  options: {
    readonly orphanRoot?: string;
    readonly failRemovalOn?: string;
    readonly failedOutcomeOn?: string;
    readonly dataMoverLayer?: Layer.Layer<DataMover>;
    readonly noDataMover?: boolean;
    readonly onOrphanRemoval?: () => void;
    readonly onAfterRemoval?: (item: ReclaimableStorageItem) => Effect.Effect<void>;
  } = {},
) => {
  const harness = makeHarness(
    options.dataMoverLayer === undefined ? {} : { dataMoverLayer: options.dataMoverLayer },
  );
  const paths = makeLandoPaths({
    userDataRoot: harness.userDataRoot,
    userCacheRoot: `${harness.userDataRoot}/cache`,
    userConfRoot: `${harness.userDataRoot}/config`,
    systemPluginRoot: `${harness.userDataRoot}/system-plugins`,
    platform: "linux",
  });
  let reportOnlyVolumes: string[] = ["legacy-volume"];
  let items: ReclaimableStorageItem[] = [
    { kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 },
    { kind: "untagged-image", id: "leaf", name: "leaf", sizeBytes: 2048 },
  ];
  let inspectionCalls = 0;
  const orphanResources: ReadonlyArray<DataRootResource> =
    options.orphanRoot === undefined
      ? []
      : [
          {
            kind: "container",
            id: "orphan-container",
            name: "orphan-web",
            dataRoot: options.orphanRoot,
          },
        ];
  const removals: Array<{
    readonly items: ReadonlyArray<ReclaimableStorageItem>;
    readonly expected: EngineIdentity;
  }> = [];
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: providerId,
    engineIdentity: engine,
    capabilities: {
      ...TestRuntimeProvider.capabilities,
      privateStorageReclaim: true,
      ...(options.orphanRoot === undefined ? {} : { dataRootResources: true }),
    },
    ...(options.orphanRoot === undefined
      ? {}
      : {
          listDataRootResources: Effect.succeed(orphanResources),
          removeDataRootResource: (resource: DataRootResource) =>
            Effect.sync(() => {
              if (resource.id === "orphan-container") options.onOrphanRemoval?.();
              return "removed" as const;
            }),
        }),
    inspectReclaimableStorage: () =>
      Effect.sync(() => {
        inspectionCalls += 1;
        const anonymous = items.filter((item) => item.kind === "anonymous-volume").length;
        const imageItems = items.filter((item) => item.kind === "untagged-image");
        const parents = new Set(
          imageItems.flatMap((item) => (item.parent === undefined ? [] : [item.parent])),
        );
        return {
          placement: "verified" as const,
          engine,
          counts: {
            anonymousVolume: anonymous,
            danglingImage: imageItems.filter((item) => !parents.has(item.id)).length,
          },
          reportOnlyVolumes,
          items: [...items],
        };
      }),
    removeReclaimableStorage: (requested, expected) =>
      Effect.gen(function* () {
        removals.push({ items: requested, expected });
        const failed = requested.find((item) => item.id === options.failRemovalOn);
        if (failed !== undefined) {
          return yield* Effect.fail(
            new ProviderUnavailableError({
              providerId,
              operation: "removeReclaimableStorage",
              message: "forced runtime storage removal failure",
              remediation: "Repair the provider and retry.",
            }),
          );
        }
        if (requested.some((item) => item.id === options.failedOutcomeOn)) {
          return {
            placement: "verified" as const,
            outcomes: requested.map((item) => ({
              kind: item.kind,
              id: item.id,
              outcome: "failed" as const,
              reason: "forced provider item failure",
            })),
          };
        }
        const removed = items.filter((item) =>
          requested.some((target) => target.kind === item.kind && target.id === item.id),
        );
        items = items.filter(
          (item) => !requested.some((target) => target.kind === item.kind && target.id === item.id),
        );
        for (const item of removed) yield* options.onAfterRemoval?.(item) ?? Effect.void;
        return {
          placement: "verified" as const,
          outcomes: requested.map((item) => ({
            kind: item.kind,
            id: item.id,
            outcome: "removed" as const,
          })),
        };
      }),
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    select: () => Effect.succeed(provider),
    observeRuntime: Effect.succeed([
      {
        providerId,
        runtimeObservation: { state: "running" as const },
        appliedPlans: [],
        services: [],
        volumes: [],
      },
    ]),
  });
  const layer = Layer.mergeAll(
    options.noDataMover === true ? harness.baseLayer : harness.layer,
    Layer.succeed(PathsService, paths),
    BunFileSystem.layer,
    Layer.succeed(RuntimeProviderRegistry, registry),
  );
  return {
    harness,
    layer,
    removals,
    inspectionCalls: () => inspectionCalls,
    items: () => items,
    setReportOnlyVolumes: (next: string[]) => {
      reportOnlyVolumes = next;
    },
    setItems: (next: ReclaimableStorageItem[]) => {
      items = next;
    },
    setBuildIndex: (index: {
      readonly results?: ReadonlyArray<ArtifactBuildResult>;
      readonly claims?: ReadonlyArray<ArtifactBuildClaim>;
    }) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const stateStore = yield* StateStore;
          const bucket = yield* openArtifactBuildResults(stateStore);
          yield* bucket.set({ results: [...(index.results ?? [])], claims: [...(index.claims ?? [])] });
        }).pipe(Effect.provide(layer)),
      ),
    corruptBuildIndex: async (bytes: string | Uint8Array) => {
      const bucket = await Effect.runPromise(
        Effect.gen(function* () {
          const stateStore = yield* StateStore;
          return yield* openArtifactBuildResults(stateStore);
        }).pipe(Effect.provide(layer)),
      );
      await Effect.runPromise(harness.stateStore.writeRaw(bucket.path, bytes));
    },
  };
};

type FixtureLayer = ReturnType<typeof makeFixture>["layer"];
const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<FixtureLayer>>, layer: FixtureLayer) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer)));

test("apps:gc reports verified private runtime storage with an approval token", async () => {
  const fixture = makeFixture();
  const { report } = await run(prepareAppsGc(), fixture.layer);
  expect(report.runtimeStorage).toHaveLength(1);
  expect(report.runtimeStorage[0]).toMatchObject({
    provider: providerId,
    engine,
    items: [
      { kind: "anonymous-volume", id: "anon", sizeBytes: 1024 },
      { kind: "untagged-image", id: "leaf", sizeBytes: 2048 },
    ],
    totalBytes: 3072,
    reportOnlyVolumes: ["legacy-volume"],
  });
  expect(report.runtimeStorage[0]?.approval).toMatch(/^v1:[0-9a-f]{32}$/u);
  expect(report.runtimeStorage[0]?.approveCommand).toBe(
    `lando apps:gc --prune --approve ${report.runtimeStorage[0]?.approval}`,
  );
  expect(report.runtimeStorageScans).toEqual([
    { provider: providerId, status: "scanned", endpoint: engine.endpoint },
  ]);
  expect(report.runtimeStorageOutcomes).toEqual([]);
  expect(fixture.removals).toEqual([]);
});

test("report-only volumes do not change the approval token, but item changes do", async () => {
  const fixture = makeFixture();
  const first = await run(prepareAppsGc(), fixture.layer);
  const firstApproval = first.report.runtimeStorage[0]?.approval;
  expect(firstApproval).toBeDefined();
  fixture.setReportOnlyVolumes(["another-legacy-volume"]);
  const second = await run(prepareAppsGc(), fixture.layer);
  expect(second.report.runtimeStorage[0]?.approval).toBe(firstApproval);
  fixture.setItems([
    { kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 },
    { kind: "untagged-image", id: "leaf", name: "leaf", sizeBytes: 2048 },
    { kind: "untagged-image", id: "extra", name: "extra" },
  ]);
  const third = await run(prepareAppsGc(), fixture.layer);
  expect(third.report.runtimeStorage[0]?.approval).not.toBe(firstApproval);
});

test("--yes without --approve keeps private runtime storage", async () => {
  const fixture = makeFixture();
  const prepared = await run(
    prepareAppsGc({ yes: true }, { prune: true, orphansConfirmed: false }),
    fixture.layer,
  );
  expect(prepared.report.runtimeStorage).toHaveLength(1);
  const result = await run(prepared.prune, fixture.layer);
  expect(result.runtimeStorage).toHaveLength(1);
  expect(result.runtimeStorageOutcomes).toEqual([]);
  expect(fixture.removals).toEqual([]);
});

test("interactive prune removes the runtime storage row after acceptance", async () => {
  const fixture = makeFixture();
  const prepared = await run(prepareAppsGc({}, { prune: true, orphansConfirmed: true }), fixture.layer);
  const row = prepared.report.runtimeStorage[0];
  if (row === undefined) throw new Error("Expected runtime storage row");
  const approval = row.approval;
  if (approval === undefined) throw new Error("Expected runtime storage approval");
  const result = await run(prepared.prune, fixture.layer);
  expect(fixture.removals.map((removal) => removal.items[0])).toEqual([...row.items]);
  expect(fixture.removals.every((removal) => removal.expected === engine)).toBe(true);
  expect(fixture.items()).toEqual([]);
  expect(result.runtimeStorage).toEqual([]);
  expect(result.runtimeStorageOutcomes).toEqual([
    {
      provider: providerId,
      approval,
      outcomes: [
        { kind: "anonymous-volume", id: "anon", outcome: "removed" },
        { kind: "untagged-image", id: "leaf", outcome: "removed" },
      ],
    },
  ]);
});

test("explicit approval removes that row and reports stale tokens as unmatched", async () => {
  const fixture = makeFixture();
  const listed = await run(prepareAppsGc(), fixture.layer);
  const approval = listed.report.runtimeStorage[0]?.approval;
  if (approval === undefined) throw new Error("Expected runtime storage approval");
  const stale = `v1:${"0".repeat(32)}`;
  const prepared = await run(
    prepareAppsGc({}, { prune: true, approved: [approval, stale], orphansConfirmed: false }),
    fixture.layer,
  );
  const result = await run(prepared.prune, fixture.layer);
  expect(result.unmatchedApprovals).toEqual([stale]);
  expect(result.runtimeStorage).toEqual([]);
  expect(result.runtimeStorageOutcomes).toMatchObject([
    { provider: providerId, approval, outcomes: [{ id: "anon" }, { id: "leaf" }] },
  ]);
  expect(fixture.removals.flatMap((removal) => removal.items).map((item) => item.id)).toEqual([
    "anon",
    "leaf",
  ]);
});

test("changed inventory after confirmation removes nothing and reports the changed evidence", async () => {
  const fixture = makeFixture();
  const prepared = await run(prepareAppsGc({}, { prune: true, orphansConfirmed: true }), fixture.layer);
  const approval = prepared.report.runtimeStorage[0]?.approval;
  if (approval === undefined) throw new Error("Expected runtime storage approval");
  fixture.setItems([{ kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 }]);
  const result = await run(prepared.prune, fixture.layer);
  expect(fixture.removals).toEqual([]);
  expect(result.runtimeStorageOutcomes).toEqual([
    {
      provider: providerId,
      approval,
      outcomes: [],
      reason: "Evidence changed after confirmation; run apps:gc again.",
    },
  ]);
});

test("a provider without the capability is reported as unsupported without inspection", async () => {
  const harness = makeHarness();
  const paths = makeLandoPaths({ userDataRoot: harness.userDataRoot, platform: "linux" });
  let inspections = 0;
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: providerId,
    capabilities: { ...TestRuntimeProvider.capabilities },
    inspectReclaimableStorage: () =>
      Effect.sync(() => {
        inspections += 1;
        return {
          placement: "unverified" as const,
          reason: "storage-not-contained" as const,
          detail: "unused",
        };
      }),
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    select: () => Effect.succeed(provider),
    observeRuntime: Effect.succeed([
      {
        providerId,
        runtimeObservation: { state: "running" as const },
        appliedPlans: [],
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
  const { report } = await run(prepareAppsGc(), layer);
  expect(report.runtimeStorage).toEqual([]);
  expect(report.runtimeStorageScans).toEqual([
    { provider: providerId, status: "skipped", reason: "unsupported" },
  ]);
  expect(inspections).toBe(0);
});

const claimedAt = DateTime.makeUnsafe("2026-11-14T00:00:00Z");
const liveClaim = (artifactRef: string): ArtifactBuildClaim => ({
  id: "claim-1",
  providerId: String(providerId),
  artifactRef,
  pid: process.pid,
  claimedAt,
});
const completeResult = (artifactRef: string, artifactDigest?: string): ArtifactBuildResult => ({
  owner: "root-owner",
  providerId: String(providerId),
  phase: "artifact",
  service: ServiceName.make("web"),
  buildKey: "build-key",
  artifactRef,
  ...(artifactDigest === undefined ? {} : { artifactDigest }),
  artifactOrigin: "build",
  outcome: "complete",
  durationMs: 1,
  transcriptPath: AbsolutePath.make("/tmp/build.log"),
  completedAt: claimedAt,
});

test("a live build claim hides untagged images from inventory and protects them from removal", async () => {
  const fixture = makeFixture();
  await fixture.setBuildIndex({ claims: [liveClaim("lando-build-protected")], results: [] });
  const { report } = await run(prepareAppsGc(), fixture.layer);
  expect(report.runtimeStorage[0]?.items).toEqual([
    { kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 },
  ]);
  const approval = report.runtimeStorage[0]?.approval;
  if (approval === undefined) throw new Error("Expected runtime storage approval");
  const prepared = await run(
    prepareAppsGc({}, { prune: true, approved: [approval], orphansConfirmed: false }),
    fixture.layer,
  );
  const result = await run(prepared.prune, fixture.layer);
  expect(fixture.items().map((item) => item.id)).toEqual(["leaf"]);
  expect(fixture.removals.flatMap((removal) => removal.items).map((item) => item.id)).toEqual(["anon"]);
  expect(result.runtimeStorageOutcomes).toEqual([
    {
      provider: providerId,
      approval,
      outcomes: [{ kind: "anonymous-volume", id: "anon", outcome: "removed" }],
    },
  ]);
});

test("a recorded build result digest protects its untagged image and parent chain", async () => {
  const fixture = makeFixture();
  fixture.setItems([
    { kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 },
    { kind: "untagged-image", id: "leaf", name: "leaf", parent: "parent", sizeBytes: 2048 },
    { kind: "untagged-image", id: "parent", name: "parent" },
  ]);
  await fixture.setBuildIndex({
    results: [completeResult("lando-build-old", "sha256:leaf")],
    claims: [],
  });
  const { report } = await run(prepareAppsGc(), fixture.layer);
  expect(report.runtimeStorage[0]?.items).toEqual([
    { kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 },
  ]);
  expect(report.runtimeStorage[0]?.approval).toBeDefined();
});

test("a live claim appearing between approval and removal prevents image deletion", async () => {
  const fixture = makeFixture();
  const { report } = await run(prepareAppsGc(), fixture.layer);
  const row = report.runtimeStorage[0];
  if (row?.approval === undefined) throw new Error("Expected runtime storage row");
  const observed = [{ providerId, runtimeObserved: true }];
  const prepared = await run(prepareReclaimableRuntimeStorage({ approved: [row], observed }), fixture.layer);
  await fixture.setBuildIndex({ claims: [liveClaim("lando-build-late")], results: [] });
  const reclaimed = await run(reclaimPreparedRuntimeStorage(prepared), fixture.layer);
  expect(fixture.items().map((item) => item.id)).toEqual(["leaf"]);
  expect(fixture.removals.flatMap((removal) => removal.items).map((item) => item.id)).toEqual(["anon"]);
  expect(reclaimed[0]?.outcomes).toEqual([
    { kind: "anonymous-volume", id: "anon", outcome: "removed" },
    {
      kind: "untagged-image",
      id: "leaf",
      outcome: "changed",
      reason: "An active build claim, recorded build result, or saved snapshot protects this image.",
    },
  ]);
});

test("a snapshot catalog digest protects its untagged image", async () => {
  const snapshot: SnapshotInfo = {
    owner: planAppIdentity({ root: AbsolutePath.make("/tmp/snapshot-app") }),
    id: "snapshot-1",
    store: { app: AppId.make("app"), store: "database" },
    digest: "sha256:archive",
    sizeBytes: 1,
    createdAt: claimedAt,
    native: {
      provider: providerId,
      id: "snapshot-1",
      digest: "sha256:leaf",
      sizeBytes: 2048,
      format: "native",
    },
  };
  const dataMover = {
    ...makeTestDataMover().service,
    listSnapshots: () => Effect.succeed([snapshot]),
  };
  const fixture = makeFixture({ dataMoverLayer: Layer.succeed(DataMover, dataMover) });
  const { report } = await run(prepareAppsGc(), fixture.layer);
  expect(report.runtimeStorage[0]?.items).toEqual([
    { kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 },
  ]);
  const approval = report.runtimeStorage[0]?.approval;
  if (approval === undefined) throw new Error("Expected runtime storage approval");
  const prepared = await run(
    prepareAppsGc({}, { prune: true, approved: [approval], orphansConfirmed: false }),
    fixture.layer,
  );
  await run(prepared.prune, fixture.layer);
  expect(fixture.items().map((item) => item.id)).toEqual(["leaf"]);
});

test("a hard removal failure after a successful delete keeps the completed outcome and row reason", async () => {
  const fixture = makeFixture({ failRemovalOn: "leaf" });
  const listed = await run(prepareAppsGc(), fixture.layer);
  const approval = listed.report.runtimeStorage[0]?.approval;
  if (approval === undefined) throw new Error("Expected runtime storage approval");
  const prepared = await run(
    prepareAppsGc({}, { prune: true, approved: [approval], orphansConfirmed: false }),
    fixture.layer,
  );
  const result = await run(prepared.prune, fixture.layer);
  expect(result.runtimeStorageOutcomes).toEqual([
    {
      provider: providerId,
      approval,
      outcomes: [{ kind: "anonymous-volume", id: "anon", outcome: "removed" }],
      reason: "forced runtime storage removal failure",
    },
  ]);
  expect(fixture.items().map((item) => item.id)).toEqual(["leaf"]);
});

test("orphan cleanup that adds a dangling volume leaves the approved items removable and the new item alone", async () => {
  let fixture: ReturnType<typeof makeFixture>;
  const base = makeFixture();
  const orphanRoot = `${base.harness.userDataRoot}/missing-orphan-root`;
  fixture = makeFixture({
    orphanRoot,
    onOrphanRemoval: () => {
      fixture.setItems([
        ...fixture.items(),
        { kind: "anonymous-volume", id: "new-vol", name: "new-vol", sizeBytes: 512 },
      ]);
    },
  });
  const listed = await run(prepareAppsGc(), fixture.layer);
  const runtime = listed.report.runtimeStorage[0];
  const orphan = listed.report.orphanedDataRoots[0];
  if (runtime?.approval === undefined || orphan === undefined) {
    throw new Error("Expected runtime storage and orphaned data root rows");
  }
  const prepared = await run(
    prepareAppsGc(
      {},
      {
        prune: true,
        approved: [runtime.approval, orphan.approval],
        orphansConfirmed: false,
      },
    ),
    fixture.layer,
  );
  const result = await run(prepared.prune, fixture.layer);
  expect(result.orphans[0]?.outcome).toBe("reclaimed");
  expect(result.runtimeStorageOutcomes).toEqual([
    {
      provider: providerId,
      approval: runtime.approval,
      outcomes: [
        { kind: "anonymous-volume", id: "anon", outcome: "removed" },
        { kind: "untagged-image", id: "leaf", outcome: "removed" },
      ],
    },
  ]);
  expect(fixture.items().map((item) => item.id)).toEqual(["new-vol"]);
  expect(fixture.removals.flatMap((removal) => removal.items).map((item) => item.id)).toEqual([
    "anon",
    "leaf",
  ]);
});

test("an unobserved provider without private storage capability is unsupported, not runtime-not-running", async () => {
  const fixture = makeFixture();
  const unmapped = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    select: () =>
      Effect.succeed({
        ...TestRuntimeProvider,
        id: providerId,
        engineIdentity: engine,
        capabilities: { ...TestRuntimeProvider.capabilities },
      }),
    observeRuntime: Effect.succeed([
      {
        providerId,
        runtimeObservation: { state: "unobserved" },
        appliedPlans: [],
        services: [],
        volumes: [],
      },
    ]),
  });
  const layer = Layer.mergeAll(
    fixture.harness.layer,
    Layer.succeed(
      PathsService,
      makeLandoPaths({
        userDataRoot: fixture.harness.userDataRoot,
        userCacheRoot: `${fixture.harness.userDataRoot}/cache`,
        userConfRoot: `${fixture.harness.userDataRoot}/config`,
        systemPluginRoot: `${fixture.harness.userDataRoot}/system-plugins`,
        platform: "linux",
      }),
    ),
    BunFileSystem.layer,
    Layer.succeed(RuntimeProviderRegistry, unmapped),
  );
  const { report } = await run(prepareAppsGc(), layer);
  expect(report.runtimeStorageScans).toEqual([
    { provider: providerId, status: "skipped", reason: "unsupported", endpoint: engine.endpoint },
  ]);
});

test("an unobserved provider declaring private storage capability is runtime-not-running", async () => {
  const fixture = makeFixture();
  const declared = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    select: () =>
      Effect.succeed({
        ...TestRuntimeProvider,
        id: providerId,
        engineIdentity: engine,
        capabilities: { ...TestRuntimeProvider.capabilities, privateStorageReclaim: true },
        inspectReclaimableStorage: () =>
          Effect.succeed({
            placement: "verified" as const,
            engine,
            counts: { anonymousVolume: 0, danglingImage: 0 },
            reportOnlyVolumes: [],
            items: [],
          }),
        removeReclaimableStorage: () => Effect.die("must not remove"),
      }),
    observeRuntime: Effect.succeed([
      {
        providerId,
        runtimeObservation: { state: "unobserved" },
        appliedPlans: [],
        services: [],
        volumes: [],
      },
    ]),
  });
  const layer = Layer.mergeAll(
    fixture.harness.layer,
    Layer.succeed(
      PathsService,
      makeLandoPaths({
        userDataRoot: fixture.harness.userDataRoot,
        userCacheRoot: `${fixture.harness.userDataRoot}/cache`,
        userConfRoot: `${fixture.harness.userDataRoot}/config`,
        systemPluginRoot: `${fixture.harness.userDataRoot}/system-plugins`,
        platform: "linux",
      }),
    ),
    BunFileSystem.layer,
    Layer.succeed(RuntimeProviderRegistry, declared),
  );
  const { report } = await run(prepareAppsGc(), layer);
  expect(report.runtimeStorageScans).toEqual([
    { provider: providerId, status: "skipped", reason: "runtime-not-running" },
  ]);
});

const pruneWithApproval = async (fixture: ReturnType<typeof makeFixture>, approval: string) => {
  const prepared = await run(
    prepareAppsGc({}, { prune: true, approved: [approval], orphansConfirmed: false }),
    fixture.layer,
  );
  return run(prepared.prune, fixture.layer);
};

const emptyBuildIndex = { results: [], claims: [] };
test.each([
  ["corrupt", "not a valid state frame", /decode|corrupt|State store/i],
  ["newer version", encodeFrame("binary", 3, emptyBuildIndex, emptyBuildIndex), /newer-version/i],
  ["older version", encodeFrame("binary", 1, emptyBuildIndex, emptyBuildIndex), /\(version\)/i],
] as const)(
  "a %s build index offers volumes only, keeps images, and reports the reason on the row",
  async (_name, bytes, expected) => {
    const volumeOnly = makeFixture();
    volumeOnly.setItems([{ kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 }]);
    const baseline = await run(prepareAppsGc(), volumeOnly.layer);
    const baselineApproval = baseline.report.runtimeStorage[0]?.approval;
    const fixture = makeFixture();
    await fixture.corruptBuildIndex(bytes);
    const listed = await run(prepareAppsGc(), fixture.layer);
    const row = listed.report.runtimeStorage[0];
    const message = row?.message;
    expect(row?.items).toEqual([{ kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 }]);
    expect(row?.approval).toBe(baselineApproval);
    expect(message).toMatch(expected);
    expect(listed.report.runtimeStorageScans[0]).toMatchObject({
      provider: providerId,
      status: "failed",
    });
    expect(listed.report.runtimeStorageScans[0]?.message).toBe(message);
    const approval = row?.approval;
    if (approval === undefined) throw new Error("Expected runtime storage approval");
    const result = await pruneWithApproval(fixture, approval);
    expect(fixture.items().map((item) => item.id)).toEqual(["leaf"]);
    expect(fixture.removals.flatMap((removal) => removal.items).map((item) => item.id)).toEqual(["anon"]);
    expect(result.runtimeStorageOutcomes).toHaveLength(1);
    expect(result.runtimeStorageOutcomes[0]?.outcomes).toEqual([
      { kind: "anonymous-volume", id: "anon", outcome: "removed" },
    ]);
    expect(result.runtimeStorageOutcomes[0]?.reason).toBeUndefined();
  },
);

test("an absent DataMover offers volumes only, keeps images, and reports the reason on the row", async () => {
  const volumeOnly = makeFixture();
  volumeOnly.setItems([{ kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 }]);
  const baseline = await run(prepareAppsGc(), volumeOnly.layer);
  const fixture = makeFixture({ noDataMover: true });
  const listed = await run(prepareAppsGc(), fixture.layer);
  const row = listed.report.runtimeStorage[0];
  const message = row?.message;
  expect(row?.items).toEqual([{ kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 }]);
  expect(row?.approval).toBe(baseline.report.runtimeStorage[0]?.approval);
  expect(message).toContain("DataMover");
  expect(listed.report.runtimeStorageScans[0]).toMatchObject({
    provider: providerId,
    status: "failed",
  });
  expect(listed.report.runtimeStorageScans[0]?.message).toBe(message);
  const approval = row?.approval;
  if (approval === undefined) throw new Error("Expected runtime storage approval");
  const result = await pruneWithApproval(fixture, approval);
  expect(fixture.items().map((item) => item.id)).toEqual(["leaf"]);
  expect(fixture.removals.flatMap((removal) => removal.items).map((item) => item.id)).toEqual(["anon"]);
  expect(result.runtimeStorageOutcomes[0]?.reason).toBeUndefined();
});

test("a protection that appears between two image deletes keeps the second image", async () => {
  let fixture: ReturnType<typeof makeFixture>;
  fixture = makeFixture({
    onAfterRemoval: (item) =>
      item.id === "a"
        ? Effect.promise(() =>
            fixture.setBuildIndex({ claims: [liveClaim("lando-build-between")], results: [] }),
          )
        : Effect.void,
  });
  fixture.setItems([
    { kind: "untagged-image", id: "a", name: "a", sizeBytes: 1024 },
    { kind: "untagged-image", id: "b", name: "b", sizeBytes: 1024 },
  ]);
  const listed = await run(prepareAppsGc(), fixture.layer);
  const approval = listed.report.runtimeStorage[0]?.approval;
  if (approval === undefined) throw new Error("Expected runtime storage approval");
  const result = await pruneWithApproval(fixture, approval);
  expect(fixture.items().map((item) => item.id)).toEqual(["b"]);
  expect(fixture.removals.flatMap((removal) => removal.items).map((item) => item.id)).toEqual(["a"]);
  expect(result.runtimeStorageOutcomes).toEqual([
    {
      provider: providerId,
      approval,
      outcomes: [
        { kind: "untagged-image", id: "a", outcome: "removed" },
        {
          kind: "untagged-image",
          id: "b",
          outcome: "changed",
          reason: "An active build claim, recorded build result, or saved snapshot protects this image.",
        },
      ],
    },
  ]);
});

test("a provider failed outcome keeps prior volume outcomes and reports its reason", async () => {
  const fixture = makeFixture({ failedOutcomeOn: "leaf" });
  const listed = await run(prepareAppsGc(), fixture.layer);
  const approval = listed.report.runtimeStorage[0]?.approval;
  if (approval === undefined) throw new Error("Expected runtime storage approval");
  const result = await pruneWithApproval(fixture, approval);
  expect(fixture.items().map((item) => item.id)).toEqual(["leaf"]);
  expect(result.runtimeStorageOutcomes).toEqual([
    {
      provider: providerId,
      approval,
      outcomes: [
        { kind: "anonymous-volume", id: "anon", outcome: "removed" },
        {
          kind: "untagged-image",
          id: "leaf",
          outcome: "failed",
          reason: "forced provider item failure",
        },
      ],
      reason: "forced provider item failure",
    },
  ]);
});

const treeSnapshot = (root: string): Record<string, string> => {
  const snapshot: Record<string, string> = {};
  const walk = (directory: string, prefix: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).toSorted((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      const full = join(directory, entry.name);
      const key = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        snapshot[key] = "directory";
        walk(full, key);
      } else if (entry.isSymbolicLink()) {
        snapshot[key] = `symlink:${readlinkSync(full)}`;
      } else {
        snapshot[key] = `file:${readFileSync(full).toString("base64")}`;
      }
    }
  };
  walk(root, "");
  return snapshot;
};

test("doctor and the apps:gc listing read protections without the build lock or cache writes", async () => {
  const fixture = makeFixture();
  const catalogDir = join(fixture.harness.userDataRoot, "snapshots", "legacy");
  mkdirSync(catalogDir, { recursive: true });
  writeFileSync(
    join(catalogDir, "index.bin"),
    JSON.stringify({ version: 1, data: [{ native: { provider: "lando", id: "legacy-protected" } }] }),
  );
  const cacheRoot = join(fixture.harness.userDataRoot, "cache");
  expect(existsSync(cacheRoot)).toBe(false);
  const before = treeSnapshot(fixture.harness.userDataRoot);
  const lock = spyOn(BuildArtifactLock, "withBuiltArtifactsLock");
  try {
    const listed = await run(prepareAppsGc(), fixture.layer);
    expect(lock.mock.calls).toHaveLength(0);
    expect(listed.report.runtimeStorageScans[0]).toMatchObject({ provider: providerId, status: "scanned" });
    expect(listed.report.runtimeStorage[0]?.message).toBeUndefined();
    expect(treeSnapshot(fixture.harness.userDataRoot)).toEqual(before);

    const inspected = await run(
      inspectReclaimableRuntimeStorage([{ providerId, runtimeObserved: true }]),
      fixture.layer,
    );
    expect(lock.mock.calls).toHaveLength(0);
    expect(inspected.rows[0]?.counts).toEqual({ anonymousVolume: 1, danglingImage: 1 });
    expect(treeSnapshot(fixture.harness.userDataRoot)).toEqual(before);
  } finally {
    lock.mockRestore();
  }
});

test("prune rechecks image protections inside the built-artifacts lock", async () => {
  const fixture = makeFixture();
  const listed = await run(prepareAppsGc(), fixture.layer);
  const approval = listed.report.runtimeStorage[0]?.approval;
  if (approval === undefined) throw new Error("Expected runtime storage approval");
  const prepared = await run(
    prepareAppsGc({}, { prune: true, approved: [approval], orphansConfirmed: false }),
    fixture.layer,
  );
  let activeLocks = 0;
  const readLockDepths: number[] = [];
  const originalLock = BuildArtifactLock.withBuiltArtifactsLock;
  const lock = spyOn(BuildArtifactLock, "withBuiltArtifactsLock").mockImplementation((body) =>
    Effect.suspend(() => {
      activeLocks += 1;
      return originalLock(body).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            activeLocks -= 1;
          }),
        ),
      );
    }),
  );
  const originalRead = ReclaimableStorageProtection.readReclaimableImageProtections;
  const read = spyOn(ReclaimableStorageProtection, "readReclaimableImageProtections").mockImplementation(
    () => {
      readLockDepths.push(activeLocks);
      return originalRead();
    },
  );
  try {
    await run(prepared.prune, fixture.layer);
    expect(lock.mock.calls.length).toBeGreaterThan(0);
    expect(readLockDepths.at(-1)).toBe(1);
    expect(fixture.removals.map((removal) => removal.items.map((item) => item.id))).toEqual([
      ["anon"],
      ["leaf"],
    ]);
  } finally {
    read.mockRestore();
    lock.mockRestore();
  }
});

test("strict protection and legacy snapshot-catalog reads leave the disk cache unchanged", async () => {
  const root = mkdtempSync(join(tmpdir(), "lando-protection-read-"));
  const paths = makeLandoPaths({
    userDataRoot: join(root, "data"),
    userCacheRoot: join(root, "cache"),
    userConfRoot: join(root, "conf"),
    systemPluginRoot: join(root, "plugins"),
    platform: "linux",
  });
  try {
    const catalogDir = join(paths.snapshotsDir, "legacy");
    mkdirSync(catalogDir, { recursive: true });
    writeFileSync(
      join(catalogDir, "index.bin"),
      JSON.stringify({ version: 1, data: [{ native: { provider: "lando", id: "legacy-protected" } }] }),
    );
    const store = makeStateStore({ privateFileAccess: ownerOnlyFileAccess, roots: paths.roots });
    const bucket = await Effect.runPromise(openArtifactBuildResults(store, "manage"));
    await Effect.runPromise(
      bucket.set({
        results: [completeResult("lando-build-index")],
        claims: [liveClaim("lando-build-live")],
      }),
    );
    const layer = Layer.mergeAll(
      Layer.succeed(PathsService, paths),
      Layer.succeed(StateStore, store),
      Layer.succeed(DataMover, makeTestDataMover().service),
    );
    const before = treeSnapshot(root);
    const protections = await Effect.runPromise(
      readReclaimableImageProtections().pipe(Effect.provide(layer)),
    );
    expect(protections.liveBuildClaim).toBe(true);
    expect([...protections.imageIds]).toEqual(
      expect.arrayContaining(["lando-build-index", "lando-build-live", "legacy-protected"]),
    );
    expect(treeSnapshot(root)).toEqual(before);

    writeFileSync(bucket.path, "not a valid state frame");
    const corruptBefore = treeSnapshot(root);
    const failed = await Effect.runPromise(
      Effect.result(readReclaimableImageProtections().pipe(Effect.provide(layer))),
    );
    expect(Result.isFailure(failed)).toBe(true);
    expect(treeSnapshot(root)).toEqual(corruptBefore);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
