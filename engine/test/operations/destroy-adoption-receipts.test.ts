import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptLegacyDataRoot } from "@lando/container-runtime/data-root-adoption";
import { containerOwnershipLabels } from "@lando/container-runtime/native-ownership";
import { serviceContainerName } from "@lando/container-runtime/plan";
import {
  makeOwnedResourcesCleanup,
  makeResourceOwnershipStore,
} from "@lando/container-runtime/provider-assembly";
import { AbsolutePath, AppId, ServiceName, planAppIdentity } from "@lando/sdk/schema";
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
  ["user", false, true],
  ["global", false, true],
  ["user", true, true],
  ["user", true, false],
  ["global", true, false],
] as const)("%s destroy reports or forgets adoption receipts (%s, %s)", async (kind, mixed, explicit) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "lando-destroy-adoption-receipts-")));
  try {
    const dataRoot = AbsolutePath.make(base);
    const root = AbsolutePath.make(join(base, kind === "global" ? "global" : "app"));
    await mkdir(root);
    const id = AppId.make(kind === "global" ? "global" : "app");
    const providerId = userPlan.provider;
    const web = ServiceName.make("web");
    const prior = makeAppPlanFixture({ id, name: id, slug: id, root, provider: providerId, stores: [] });
    const marker = podmanStorage("unix:///fixture.sock").identity;
    const legacy = { endpoint: marker.endpoint, fingerprint: "a".repeat(64) };
    const plugin = makePluginStateStore(makeTestStateStore().service, dataRoot, {
      enforce: async () => undefined,
      verify: async () => undefined,
    });
    const oldStore = makeResourceOwnershipStore(providerId, plugin, legacy);
    const currentStore = makeResourceOwnershipStore(providerId, plugin, marker, {});
    const oldName = serviceContainerName(prior, web);
    const oldNativeId = "adopted-legacy-web";
    const gone = { status: 404, body: "" };
    await Effect.runPromise(
      adoptLegacyDataRoot({ ...prior, identity: { ...planAppIdentity(prior), dataRoot } }, prior, {
        store: oldStore,
        request: ({ path }) =>
          Effect.succeed(
            path === `/containers/${encodeURIComponent(oldName)}/json`
              ? {
                  status: 200,
                  body: JSON.stringify({
                    Id: oldNativeId,
                    Name: oldName,
                    Config: { Labels: containerOwnershipLabels(prior, web) },
                  }),
                }
              : gone,
          ),
      }),
    );
    expect((await Effect.runPromise(oldStore.load(root)))?.groups).toEqual([
      {
        engine: legacy,
        resources: [],
        adoptions: [
          {
            previousAppId: id,
            dataRoot,
            receipts: [
              {
                kind: "container",
                appId: id,
                appRoot: root,
                providerId,
                dataRoot,
                nativeName: oldName,
                nativeId: oldNativeId,
              },
            ],
          },
        ],
      },
    ]);

    const peer = AppId.make("connected");
    const connected = makeAppPlanFixture({
      id: peer,
      name: peer,
      slug: peer,
      root,
      provider: providerId,
      stores: [],
    });
    if (mixed) await Effect.runPromise(currentStore.prepare(connected));
    const connectedName = serviceContainerName(connected, web);
    const connectedNativeId = "connected-web";
    let present = mixed;
    const cleanupCalls: Array<readonly AppId[] | undefined> = [];
    const cleanup = makeOwnedResourcesCleanup({
      ctx: { providerId, remediation: "Retry fixture cleanup.", env: {} },
      store: currentStore,
      api: {
        request: ({ method, path }) =>
          Effect.sync(() => {
            if (
              present &&
              method === "GET" &&
              path === `/containers/${encodeURIComponent(connectedName)}/json`
            )
              return {
                status: 200,
                body: JSON.stringify({
                  Id: connectedNativeId,
                  Name: connectedName,
                  Config: { Labels: containerOwnershipLabels(connected, web) },
                }),
              };
            if (present && method === "DELETE" && path.startsWith(`/containers/${connectedNativeId}?`)) {
              present = false;
              return { status: 204, body: "" };
            }
            return gone;
          }),
      },
    });
    const provider = {
      ...TestRuntimeProvider,
      id: providerId,
      getStatus: Effect.succeed({ state: "running" }),
      readEngineIdentity: Effect.succeed(marker),
      list: () => Effect.succeed([]),
      listVolumes: () => Effect.succeed([]),
      cleanupOwnedResources: (root, options) =>
        Effect.sync(() => cleanupCalls.push(options.appIds)).pipe(Effect.andThen(cleanup(root, options))),
    } satisfies RuntimeProviderShape;
    const records = EngineRecords.of({
      groups: (_providerId, root) =>
        currentStore.load(root).pipe(Effect.map((inventory) => inventory?.groups)),
      forget: ({ current, root, appIds }) =>
        makeResourceOwnershipStore(providerId, plugin, current, {}).forgetUnverifiedStorageRecords(
          root,
          appIds,
        ),
      observe: Effect.die("not a sweep"),
    });
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      select: () => Effect.succeed(provider),
      resourceOwnership: (_providerId, root) => currentStore.summary(root),
      divergent: {
        resolveAppliedPlan: () => Effect.succeed(undefined),
        resolveTeardownEvidence: (root, app) =>
          resolveTeardownEvidence(
            root,
            [
              {
                ...provider,
                canCleanupOwnedResources: Effect.succeed(true),
                resourceOwnership: currentStore.summary,
              },
            ],
            app,
          ),
      },
    });

    const result =
      kind === "user"
        ? await Effect.runPromise(
            withResolvedCwd(root, destroyApp({ ...(explicit ? { providerId } : {}), yes: true })).pipe(
              Effect.provideService(RuntimeProviderRegistry, registry),
              Effect.provideService(EngineRecords, records),
              Effect.provide(makeHarness({ plannedApp: prior, appliedPlans: [] }).layer),
            ),
          )
        : await Effect.runPromise(
            globalDestroy(explicit ? { providerId } : {}).pipe(
              Effect.provideService(RuntimeProviderRegistry, registry),
              Effect.provideService(EngineRecords, records),
              Effect.provide((await globalTeardownHarness(base)).layer),
            ),
          );

    if (!explicit) {
      const command =
        kind === "user"
          ? `lando destroy --provider=${providerId} --keep-data --yes`
          : `lando global:destroy --provider=${providerId} --yes`;
      const holding = result.skipped?.find(({ resource }) => resource === oldName);
      expect(holding?.remediation?.match(/`lando [^`]+`/gu)).toEqual([`\`${command}\``]);
      expect(holding?.remediation).toContain(legacy.endpoint);
      expect(present).toBe(false);
      return;
    }

    expect({
      servicesDestroyed: result.servicesDestroyed,
      cleanupCalls,
      connectedContainerPresent: present,
      remainingInventory: await Effect.runPromise(currentStore.load(root)),
    }).toEqual({
      servicesDestroyed: mixed ? [web] : [],
      cleanupCalls: mixed ? [[peer]] : [],
      connectedContainerPresent: false,
      remainingInventory: undefined,
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
