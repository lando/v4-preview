import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScratchAppError } from "@lando/core/errors";
import { AbsolutePath, type ProviderCapabilities, ProviderId } from "@lando/core/schema";
import {
  type EventService,
  PathsService,
  RuntimeProvider,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  ScratchAppService,
  type ScratchHandle,
} from "@lando/core/services";
import * as BunDataMover from "@lando/data-mover/service";
import * as AppCacheService from "@lando/engine/cache/service";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as ScratchRegistryLayer from "@lando/engine/scratch-app/registry";
import { type ScratchRegistryEntry, makeScratchRegistry } from "@lando/engine/scratch-app/registry";
import { ScratchResourceScanner } from "@lando/engine/scratch-app/scanner";
import * as ScratchAppServiceLayer from "@lando/engine/scratch-app/service";
import { ScratchInitAppPort } from "@lando/engine/scratch-app/service";
import * as LandoConfigService from "@lando/engine/services/config";
import * as LandoEventService from "@lando/engine/services/event-service";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import * as EnvSecretStore from "@lando/engine/services/secret-store";
import { layerUnavailable } from "@lando/engine/subsystems/proxy/api";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as StateStoreLayer from "@lando/state-store/service";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Layer, Stream } from "effect";

const stateStoreLayer = StateStoreLayer.layer.pipe(Layer.provide(BunProcessRunner.layer));

import { BUNDLED_PLUGIN_MODULES } from "../../src/plugins/generated/bundled.ts";
import * as TestLandofileServiceLayer from "../_support/landofile-layer.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

const testRegistry = () => makeScratchRegistry(makeStateStore({ privateFileAccess: ownerOnlyFileAccess }));

/** Seeds pass through acquisition, as a real scratch start does, before their recorded status. */
const seedRegistry = (entry: ScratchRegistryEntry) => {
  const registry = testRegistry();
  return registry.upsert("acquire", entry).pipe(Effect.andThen(registry.upsert("mark-running", entry)));
};

const providerId = ProviderId.make("lando");

const landofileRuntimeInputs = {
  ports: {
    resolveUserCacheRoot: () => process.env.LANDO_USER_CACHE_ROOT ?? tmpdir(),
    resolveUserIncludesDir: () => tmpdir(),
    sources: {},
  },
  templates: { modules: BUNDLED_PLUGIN_MODULES },
} satisfies LandofileRuntimeInputs;

const landofileServiceLayer = TestLandofileServiceLayer.layerWithInputs(landofileRuntimeInputs);
const pluginRegistryLive = PluginRegistryLayer.layerWith({}, BUNDLED_PLUGIN_MODULES);
const scratchInitAppPortLive = Layer.succeed(
  ScratchInitAppPort,
  ScratchInitAppPort.of({
    initApp: () => Promise.reject(new TypeError("scratch gc fixtures must not initialize recipes")),
  }),
);

const capabilities: ProviderCapabilities = {
  artifactBuild: false,
  artifactPull: false,
  buildSecrets: false,
  buildSsh: false,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "lando",
  hostReachability: "emulated",
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "proxy",
  routeProvider: false,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: false,
  composeSpec: "portable",
  providerExtensions: [],
};

const withTempRoots = async <T>(run: (dataRoot: string) => Promise<T>): Promise<T> => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-gc-")));
  const dataRoot = join(base, "data");
  const cacheRoot = join(base, "cache");
  await mkdir(dataRoot, { recursive: true });
  await mkdir(cacheRoot, { recursive: true });
  const previousData = process.env.LANDO_USER_DATA_ROOT;
  const previousCache = process.env.LANDO_USER_CACHE_ROOT;
  try {
    process.env.LANDO_USER_DATA_ROOT = dataRoot;
    process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
    return await run(dataRoot);
  } finally {
    if (previousData === undefined) {
      Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
    } else {
      process.env.LANDO_USER_DATA_ROOT = previousData;
    }
    if (previousCache === undefined) {
      Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
    } else {
      process.env.LANDO_USER_CACHE_ROOT = previousCache;
    }
    await rm(base, { recursive: true, force: true });
  }
};

const die = (operation: string) =>
  Effect.die(new Error(`scratch gc test provider should not call ${operation}`));

const makeLayer = (
  labelIds: ReadonlyArray<string>,
  pruned: string[],
  pruneScratch?: (id: string) => Effect.Effect<void, ScratchAppError>,
) => {
  const provider: RuntimeProviderShape = RuntimeProvider.of({
    ...TestRuntimeProvider,
    id: String(providerId),
    displayName: "Scratch GC Test Provider",
    version: "0.0.0",
    platform: "linux",
    capabilities,
    isAvailable: Effect.succeed(true),
    setup: () => Effect.void,
    getStatus: Effect.succeed({ state: "running" as const, message: "ready" }),
    getVersions: Effect.succeed({ provider: "0.0.0" }),
    buildArtifact: () => die("buildArtifact"),
    pullArtifact: () => die("pullArtifact"),
    removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
    listArtifacts: () => Effect.succeed([]),
    apply: () => die("apply"),
    restart: () => die("restart"),
    waitForExit: () => Effect.succeed({ exitCode: 0 }),
    bringDown: () => die("destroy"),
    exec: () => die("exec"),
    execStream: () => Stream.die("scratch gc test provider should not call execStream"),
    run: () => die("run"),
    runStream: () => Stream.die("scratch gc test provider should not call runStream"),
    logs: () => Stream.empty,
    inspect: () => die("inspect"),
    list: () => Effect.succeed([]),
    snapshotVolume: () => die("snapshotVolume"),
    removeVolumeSnapshot: () => die("removeVolumeSnapshot"),
    restoreVolume: () => die("restoreVolume"),
    listVolumes: () => Effect.succeed([]),
    removeVolume: () => die("removeVolume"),
    copyToService: () => die("copyToService"),
    copyFromService: () => Stream.die("scratch gc test provider should not call copyFromService"),
    exportArtifact: () => Stream.die("scratch gc test provider should not call exportArtifact"),
    importArtifact: () => die("importArtifact"),
  });
  const plannerLive = AppPlannerLayer.layer.pipe(
    Layer.provide(Layer.mergeAll(pluginRegistryLive, AppCacheService.layer, LandoConfigService.layer)),
  );
  const redactionLive = RedactionService.layer.pipe(Layer.provide(EnvSecretStore.layer));
  const eventLive = LandoEventService.layer.pipe(Layer.provide(redactionLive));
  const registryLive = Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      select: () => Effect.succeed(provider),
    }),
  );
  const scannerLive = Layer.succeed(
    ScratchResourceScanner,
    ScratchResourceScanner.of({
      listScratchIds: Effect.succeed(labelIds),
      pruneScratch: pruneScratch ?? ((id: string) => Effect.sync(() => pruned.push(id))),
      prepareScratch: (id) =>
        Effect.succeed({
          hasServices: false,
          stop: Effect.succeed(false),
          destroy: (pruneScratch?.(id) ?? Effect.sync(() => pruned.push(id))).pipe(
            Effect.as({ removed: true, skipped: [] }),
          ),
        }),
    }),
  );
  const scratchDeps = Layer.mergeAll(
    layerUnavailable,
    PrivateFileAccessService.layer,
    stateStoreLayer,
    environmentResolverLayer(),
    BunFileSystem.layer,
    stateStoreLayer,
    Layer.succeed(PathsService, makeLandoPaths()),
    landofileServiceLayer,
    plannerLive,
    registryLive,
    eventLive,
    redactionLive,
    ScratchRegistryLayer.ScratchRegistry.layer.pipe(Layer.provide(stateStoreLayer)),
    scannerLive,
    scratchInitAppPortLive,
    BunDataMover.layer.pipe(
      Layer.provide(registryLive),
      Layer.provide(
        Layer.mergeAll(
          stateStoreLayer,
          eventLive,
          redactionLive,
          Layer.succeed(PathsService, makeLandoPaths()),
          Layer.succeed(RuntimeProvider, provider),
        ),
      ),
    ),
  );
  return Layer.mergeAll(
    scratchDeps,
    ScratchAppServiceLayer.layerWith(landofileRuntimeInputs).pipe(Layer.provide(scratchDeps)),
  );
};

const testSupportLayer = (): Layer.Layer<EventService | RedactionService> => {
  const redactionLive = RedactionService.layer.pipe(Layer.provide(EnvSecretStore.layer));
  return Layer.mergeAll(redactionLive, LandoEventService.layer.pipe(Layer.provide(redactionLive)));
};

const registryEntry = (dataRoot: string, id: string): ScratchRegistryEntry => ({
  id,
  source: { kind: "fork" },
  isolate: "full",
  detached: false,
  ownerPid: 999_999_999,
  rootPath: join(dataRoot, "scratch", id, "root"),
  layout: "managed",
  status: "running",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

describe("ScratchAppServiceLayer.layer gc", () => {
  test("cross-references registry, directories, and provider labels and prunes orphans", async () => {
    await withTempRoots(async (dataRoot) => {
      const scratchBase = join(dataRoot, "scratch");
      const directoryOrphan = "scratch-dir-000001";
      const deadOwner = "scratch-dead-000002";
      const labelOrphan = "scratch-label-000003";
      const registryStaleWithLabel = "scratch-stale-label-000005";
      const unsafeLabel = "../scratch-unsafe";
      await mkdir(join(scratchBase, directoryOrphan, "root"), { recursive: true });
      await mkdir(join(scratchBase, deadOwner, "root"), { recursive: true });
      await Effect.runPromise(seedRegistry(registryEntry(dataRoot, deadOwner)));
      await Effect.runPromise(seedRegistry(registryEntry(dataRoot, registryStaleWithLabel)));

      const pruned: string[] = [];
      const layer = makeLayer([labelOrphan, registryStaleWithLabel, unsafeLabel], pruned);

      const dryRun = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) => service.gc()).pipe(
          Effect.provide(layer),
          Effect.provide(testSupportLayer()),
        ),
      );
      const candidates = [unsafeLabel, deadOwner, directoryOrphan, labelOrphan, registryStaleWithLabel];
      expect(dryRun).toEqual({ inspected: 5, candidates, reaped: [], errors: [] });

      const prunedRun = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) => service.gc({ prune: true })).pipe(
          Effect.provide(layer),
          Effect.provide(testSupportLayer()),
        ),
      );
      expect(prunedRun).toEqual({
        inspected: 5,
        candidates,
        reaped: [deadOwner, directoryOrphan, labelOrphan, registryStaleWithLabel],
        errors: [`${unsafeLabel}: unsafe scratch id`],
      });
      expect(pruned).toEqual([deadOwner, directoryOrphan, labelOrphan, registryStaleWithLabel]);
      await expect(Effect.runPromise(testRegistry().get(deadOwner))).resolves.toBeUndefined();
      expect(await readdir(scratchBase)).toEqual(["registry.bin"]);

      const second = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) => service.gc({ prune: true })).pipe(
          Effect.provide(makeLayer([], pruned)),
          Effect.provide(testSupportLayer()),
        ),
      );
      expect(second).toEqual({ inspected: 0, candidates: [], reaped: [], errors: [] });
    });
  });

  test("keeps registry state when provider prune fails", async () => {
    await withTempRoots(async (dataRoot) => {
      const id = "scratch-prune-fail-000006";
      await mkdir(join(dataRoot, "scratch", id, "root"), { recursive: true });
      await Effect.runPromise(seedRegistry(registryEntry(dataRoot, id)));
      const pruned: string[] = [];
      const layer = makeLayer([], pruned, () =>
        Effect.fail(
          new ScratchAppError({
            operation: "gc",
            message: "provider prune failed",
            remediation: "Injected provider prune failure for scratch gc fixture.",
          }),
        ),
      );
      const result = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) => service.gc({ prune: true })).pipe(
          Effect.provide(layer),
          Effect.provide(testSupportLayer()),
        ),
      );
      expect(result.reaped).toEqual([]);
      expect(result.errors).toEqual([`${id}: provider prune failed`]);
      await expect(Effect.runPromise(testRegistry().get(id))).resolves.toMatchObject({
        id,
      });
    });
  });

  test("list, resolveById, stop, and destroy are backed by the registry", async () => {
    await withTempRoots(async (dataRoot) => {
      const id = "scratch-registered-000004";
      const root = join(dataRoot, "scratch", id, "root");
      await mkdir(root, { recursive: true });
      await Effect.runPromise(seedRegistry({ ...registryEntry(dataRoot, id), detached: true }));
      const pruned: string[] = [];
      const layer = makeLayer([], pruned);

      const handle: ScratchHandle = { id, app: { kind: "scratch", id, root: AbsolutePath.make(root) } };

      const listed = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) => service.list()).pipe(
          Effect.provide(layer),
          Effect.provide(testSupportLayer()),
        ),
      );
      expect(listed).toEqual([
        {
          ...handle,
          source: { kind: "fork" },
          mode: "full",
          created: "2026-01-01T00:00:00.000Z",
          status: "detached",
        },
      ]);

      const resolved = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) => service.resolveById(id)).pipe(
          Effect.provide(layer),
          Effect.provide(testSupportLayer()),
        ),
      );
      expect(resolved).toEqual(handle);

      const stopped = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) => service.stop(id)).pipe(
          Effect.provide(layer),
          Effect.provide(testSupportLayer()),
        ),
      );
      expect(stopped).toEqual(handle);
      expect(pruned).toEqual([id]);
      await expect(Effect.runPromise(testRegistry().get(id))).resolves.toBeUndefined();

      await mkdir(root, { recursive: true });
      await Effect.runPromise(seedRegistry({ ...registryEntry(dataRoot, id), detached: true }));
      const destroyed = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) => service.destroy(id)).pipe(
          Effect.provide(layer),
          Effect.provide(testSupportLayer()),
        ),
      );
      expect(destroyed).toEqual(handle);
    });
  });
});

import { environmentResolverLayer } from "../_support/value-contracts.ts";
