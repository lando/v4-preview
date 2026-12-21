import { expect, test } from "bun:test";
import { makeLandoPaths } from "@lando/paths";
import { type EngineIdentity, ProviderId, type ReclaimableStorageItem } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

const providerId = ProviderId.make("lando");
const engine: EngineIdentity = { fingerprint: "engine-fingerprint", endpoint: "/run/podman.sock" };

const makeFixture = () => {
  const harness = makeHarness();
  const paths = makeLandoPaths({ userDataRoot: harness.userDataRoot, platform: "linux" });
  let reportOnlyVolumes: string[] = ["legacy-volume"];
  let items: ReclaimableStorageItem[] = [
    { kind: "anonymous-volume", id: "anon", name: "anon", sizeBytes: 1024 },
    { kind: "untagged-image", id: "leaf", name: "leaf", sizeBytes: 2048 },
  ];
  let inspectionCalls = 0;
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
    },
    inspectReclaimableStorage: (options) =>
      Effect.sync(() => {
        inspectionCalls += 1;
        const anonymous = items.filter((item) => item.kind === "anonymous-volume").length;
        const images = items.filter((item) => item.kind === "untagged-image").length;
        return {
          placement: "verified" as const,
          engine,
          counts: { anonymousVolume: anonymous, danglingImage: images },
          reportOnlyVolumes,
          ...(options.detail === "full" ? { items: [...items] } : {}),
        };
      }),
    removeReclaimableStorage: (requested, expected) =>
      Effect.sync(() => {
        removals.push({ items: requested, expected });
        items = items.filter(
          (item) => !requested.some((target) => target.kind === item.kind && target.id === item.id),
        );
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
    harness.layer,
    Layer.succeed(PathsService, paths),
    BunFileSystem.layer,
    Layer.succeed(RuntimeProviderRegistry, registry),
  );
  return {
    layer,
    removals,
    inspectionCalls: () => inspectionCalls,
    setReportOnlyVolumes: (next: string[]) => {
      reportOnlyVolumes = next;
    },
    setItems: (next: ReclaimableStorageItem[]) => {
      items = next;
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
  expect(fixture.removals).toEqual([{ items: row.items, expected: engine }]);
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
  expect(fixture.removals).toHaveLength(1);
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
