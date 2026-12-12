import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  GlobalConfig,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import {
  ConfigService,
  type FileSystem,
  PathsService,
  RuntimeCwd,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Layer, Schema } from "effect";
import { observeHostInventory } from "../../src/operations/host-inventory.ts";
import { listApps, listAppsWithPrune } from "../../src/operations/list-apps.ts";
import { TeardownProvider } from "../../src/providers/app-placement.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

const withUnresolvedDataRoot = async (
  failure: "initial" | "recheck",
  run: (fixture: {
    readonly layer: Layer.Layer<
      | ConfigService
      | PathsService
      | RuntimeCwd
      | RuntimeProviderRegistry
      | StateStore
      | PrivateFileAccessService
      | FileSystem
    >;
    readonly legacyPath: string;
    readonly modernPath: string;
  }) => Promise<void>,
) => {
  const root = await fs.mkdtemp(join(tmpdir(), "lando-list-data-root-"));
  const realpath = spyOn(fs, "realpath");
  try {
    const dataRoot = await fs.realpath(root);
    const paths = makeLandoPaths({
      userDataRoot: dataRoot,
      userCacheRoot: join(dataRoot, "cache"),
      userConfRoot: join(dataRoot, "config"),
    });
    const providerId = ProviderId.make("lando");
    const idleId = ProviderId.make("docker");
    const app = AppId.make("alpha");
    const appRoot = AbsolutePath.make(join(dataRoot, "missing-app"));
    const plan = {
      id: app,
      name: "alpha",
      slug: "alpha",
      root: appRoot,
      provider: providerId,
      services: {},
      routes: [],
      stores: [],
      fileSync: [],
      extensions: {},
      metadata: { resolvedAt: "2026-09-15T00:00:00.000Z", source: "applied-state", runtime: 4 },
    };
    const legacyPath = join(dataRoot, "providers", "provider-lando", "apps", "alpha.json");
    const stateDir = paths.pluginStateDir("@lando/provider-lando");
    const modernPath = join(stateDir, "applied-plans", "alpha.json");
    await fs.mkdir(join(legacyPath, ".."), { recursive: true });
    await fs.mkdir(join(modernPath, ".."), { recursive: true });
    await fs.writeFile(legacyPath, JSON.stringify({ version: 1, providerId, plan }));
    await fs.writeFile(modernPath, JSON.stringify({ version: 1, data: plan }));

    const store = makeStateStore({ privateFileAccess: ownerOnlyFileAccess, roots: paths.roots });
    const pluginStore = makePluginStateStore(store, AbsolutePath.make(stateDir), ownerOnlyFileAccess);
    const plans = makeAppliedPlanStore({ providerId: "lando", layout: "per-app" });
    const config = Schema.decodeUnknownSync(GlobalConfig)({ userDataRoot: dataRoot });
    let observations = 0;
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId, idleId]),
      appliedStateInventory: (id) =>
        id === providerId
          ? plans.listAppliedPlans(pluginStore, stateDir)
          : Effect.succeed({ plans: [], unreadable: [] }),
      pruneAppliedPlan: (_, target) => plans.pruneAppliedPlan(pluginStore, target),
      observeRuntime: Effect.map(TeardownProvider, (id) => {
        if (id === idleId) {
          return [
            {
              providerId: idleId,
              runtimeObservation: { state: "idle" },
              services: [],
              volumes: [],
              appliedPlans: [],
            },
          ];
        }
        observations += 1;
        const scopeFails = failure === "initial" || observations === 2;
        if (scopeFails) {
          // Fail canonicalization after the probe, not the separate reads or lock on the same root.
          realpath.mockRejectedValueOnce(
            Object.assign(new Error("cannot resolve data root"), { code: "EACCES" }),
          );
        }
        return [
          {
            providerId,
            runtimeObservation: { state: "running" },
            services: scopeFails
              ? [
                  {
                    app,
                    appRoot,
                    providerId,
                    status: "running",
                    service: ServiceName.make("web"),
                    containerId: "live-container",
                    labels: { [LANDO_DATA_ROOT_LABEL]: dataRoot },
                    publications: { status: "unknown" },
                  },
                ]
              : [],
            volumes: [],
            appliedPlans: [],
          },
        ];
      }),
    });
    const layer = Layer.mergeAll(
      Layer.succeed(ConfigService, {
        load: Effect.succeed(config),
        get: (key) => Effect.succeed(config[key]),
      }),
      Layer.succeed(PathsService, paths),
      Layer.succeed(RuntimeCwd, paths.roots.userDataRoot),
      Layer.succeed(RuntimeProviderRegistry, registry),
      Layer.succeed(StateStore, store),
      BunFileSystem.layer,
      PrivateFileAccessService.layer,
    );
    await run({ layer, legacyPath, modernPath });
  } finally {
    realpath.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
};

test("host inventory cannot confirm running or idle providers when the data root cannot be resolved", async () => {
  await withUnresolvedDataRoot("initial", async ({ layer }) => {
    const inventory = await Effect.runPromise(observeHostInventory().pipe(Effect.provide(layer)));
    expect(inventory.dataRootError).toMatchObject({ _tag: "StateStoreError" });
    expect(inventory).toMatchObject({ confirmedProviderIds: [], idleProviderIds: [] });
  });
});

test("list reports unknown when the provider answers but the data root cannot be resolved", async () => {
  await withUnresolvedDataRoot("initial", async ({ layer }) => {
    const result = await Effect.runPromise(listApps().pipe(Effect.provide(layer)));
    expect(result.inventoryFailures).toMatchObject([{ providerId: "data-root" }]);
    expect(result.apps).toMatchObject([{ appId: "alpha", status: "unknown" }]);
  });
});

test.each(["initial", "recheck"] as const)(
  "list --prune keeps modern and legacy records when data-root resolution fails at %s observation",
  async (failure) => {
    await withUnresolvedDataRoot(failure, async ({ layer, legacyPath, modernPath }) => {
      const result = await Effect.runPromise(listAppsWithPrune().pipe(Effect.provide(layer)));
      expect(result.pruned).toEqual([]);
      expect(await Bun.file(legacyPath).exists()).toBe(true);
      expect(await Bun.file(modernPath).exists()).toBe(true);
    });
  },
);
