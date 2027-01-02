import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeResourceOwnershipStore } from "@lando/container-runtime/provider-assembly";
import { AbsolutePath, AppId, appIdentityKey, noVolumesRemoved } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { Effect } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { globalDestroy } from "../../src/operations/global-destroy.ts";
import { resolveTeardownEvidence } from "../../src/providers/applied-state-resolution.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import { globalTeardownHarness } from "../../src/testing/global-teardown.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { makeHarness, plan as userPlan } from "./start-progress-topology-support.ts";

test.each([
  ["user", "unbound", false],
  ["user", "legacy", false],
  ["global", "unbound", false],
  ["global", "legacy", false],
  ["user", "bound", true],
  ["global", "mixed", true],
  ["user", "unknown", true],
  ["global", "unknown", true],
  ["user", "docker", true],
  ["global", "docker", true],
] as const)("%s destroy with %s inventory starts runtime: %s", async (kind, binding, prepares) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "lando-inventory-readiness-")));
  try {
    const root = AbsolutePath.make(join(base, kind === "global" ? "global" : "app"));
    await mkdir(root);
    const id = AppId.make(kind === "global" ? "global" : "app");
    const providerId = userPlan.provider;
    const plan = makeAppPlanFixture({
      id,
      root,
      provider: providerId,
      identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
      services: {},
      stores: [{ name: "data", kind: "data", scope: "app" }],
    });
    const marker = podmanStorage("unix:///fixture.sock").identity;
    const legacy = { endpoint: marker.endpoint, fingerprint: "a".repeat(64) };
    const state = makeTestStateStore();
    const plugin = makePluginStateStore(state.service, root, {
      enforce: async () => undefined,
      verify: async () => undefined,
    });
    const engine =
      binding === "legacy" || binding === "mixed" ? legacy : binding === "bound" ? marker : undefined;
    const store = makeResourceOwnershipStore(providerId, plugin, engine);
    await Effect.runPromise(store.prepare(plan));
    if (binding === "mixed") {
      const connected = makeResourceOwnershipStore(providerId, plugin, marker, {});
      await Effect.runPromise(connected.prepare(plan));
    }

    let running = false;
    const nativeCalls: string[] = [];
    const provider = {
      ...TestRuntimeProvider,
      id: providerId,
      getStatus: Effect.sync(() => ({ state: running ? ("running" as const) : ("idle" as const) })),
      isAvailable: Effect.succeed(true),
      ensureReady: Effect.sync(() => {
        nativeCalls.push("ensureReady");
        running = true;
      }),
      ...(binding === "docker"
        ? {}
        : { readEngineIdentity: Effect.sync(() => (running ? marker : undefined)) }),
      list: () =>
        Effect.sync(() => {
          nativeCalls.push("list");
          return [];
        }),
      listVolumes: () =>
        Effect.sync(() => {
          nativeCalls.push("listVolumes");
          return [];
        }),
      cleanupOwnedResources: () =>
        Effect.sync(() => {
          nativeCalls.push("cleanupOwnedResources");
          return { servicesRemoved: [], networksRemoved: 0, volumesRemoved: noVolumesRemoved };
        }),
      bringDown: () => Effect.die("no applied plan"),
      bringDownObserved: () => Effect.die("no observed container"),
      removeVolume: () => Effect.die("no observed volume"),
    } satisfies RuntimeProviderShape;
    const readGroups = () => store.load(root).pipe(Effect.map((inventory) => inventory?.groups));
    const summary = () => store.summary(root);
    const records = EngineRecords.of({
      groups: binding === "unknown" ? () => Effect.succeed(undefined) : readGroups,
      forget: ({ current, appIds }) =>
        makeResourceOwnershipStore(providerId, plugin, current, {}).forgetUnverifiedStorageRecords(
          root,
          appIds,
        ),
      observe: Effect.die("not a sweep"),
    });
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      select: () => Effect.succeed(provider),
      resourceOwnership: summary,
      divergent: {
        resolveAppliedPlan: () => Effect.succeed(undefined),
        resolveTeardownEvidence: (root, app) =>
          resolveTeardownEvidence(
            root,
            [
              {
                ...provider,
                runtimeOnline: Effect.sync(() => running),
                canCleanupOwnedResources: Effect.succeed(true),
                resourceOwnership: summary,
              },
            ],
            app,
          ),
      },
    });

    const result =
      kind === "user"
        ? await Effect.runPromise(
            withResolvedCwd(root, destroyApp({ providerId, yes: true })).pipe(
              Effect.provideService(RuntimeProviderRegistry, registry),
              Effect.provideService(EngineRecords, records),
              Effect.provide(makeHarness().layer),
            ),
          )
        : await Effect.runPromise(
            globalDestroy({ providerId }).pipe(
              Effect.provideService(RuntimeProviderRegistry, registry),
              Effect.provideService(EngineRecords, records),
              Effect.provide((await globalTeardownHarness(base)).layer),
            ),
          );

    expect(nativeCalls.filter((call) => call === "ensureReady")).toHaveLength(prepares ? 1 : 0);
    if (prepares) {
      expect(nativeCalls).toContain("cleanupOwnedResources");
    } else {
      expect(nativeCalls).toEqual([]);
      expect(await Effect.runPromise(summary())).toBeUndefined();
    }
    expect(result).toMatchObject({ dataVolumesRemoved: false, servicesDestroyed: [] });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
