import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLinuxBootId } from "@lando/container-runtime/podman/managed-status-io";
import { RUNTIME_SHUTDOWN_KEY } from "@lando/container-runtime/podman/runtime-shutdown";
import { observeHostInventory } from "@lando/engine/operations/host-inventory";
import { projectInventoryEntries as projectListEntries } from "@lando/engine/operations/list-apps-entries";
import { makeRuntimeProviderRegistry } from "@lando/engine/providers/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeLandoPaths } from "@lando/paths";
import { plugin as landoPlugin, makeRuntimeProvider } from "@lando/provider-lando";
import { type LandoPluginModule, definePlugin } from "@lando/sdk/plugins";
import { GlobalConfig, ProviderId, appliedPlanRecord } from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  ConfigService,
  ContainerHelperAssets,
  Downloader,
  HostEnvironment,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  StateStore,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Layer, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { makeTestDownloader } from "../../src/testing/downloader.ts";
import { makeTestManagedFileStore } from "../../src/testing/managed-file.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

const makeRegistryLayer = (module: LandoPluginModule, paths: ReturnType<typeof makeLandoPaths>) => {
  const config = Schema.decodeUnknownSync(GlobalConfig)({ telemetry: { enabled: false } });
  const load = Effect.succeed(config);
  const manifests = [module.manifest];
  const downloader = Effect.runSync(makeTestDownloader());
  const managedFiles = Effect.runSync(makeTestManagedFileStore());
  const httpClient = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
  );
  const stateStore = makeStateStore({ privateFileAccess: ownerOnlyFileAccess });
  return makeRuntimeProviderRegistry([module], ownerOnlyFileAccess).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          AppPlanSanitizer,
          AppPlanSanitizer.of({ sanitizeForPersistence: (plan) => appliedPlanRecord(plan) }),
        ),
        Layer.succeed(
          ConfigService,
          ConfigService.of({ load, get: (key) => Effect.map(load, (c) => c[key]) }),
        ),
        Layer.succeed(Downloader, Downloader.of(downloader.service)),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(
          ContainerHelperAssets,
          ContainerHelperAssets.of({
            locate: () => Effect.die("unused helper"),
            resolve: () => Effect.die("unused helper"),
          }),
        ),
        Layer.succeed(HostEnvironment, {}),
        Layer.succeed(ManagedFileService, managedFiles.service),
        Layer.succeed(PathsService, paths),
        Layer.succeed(
          PluginRegistry,
          PluginRegistry.of({
            list: Effect.succeed(manifests),
            load: (name) => {
              const found = manifests.find((m) => m.name === name);
              return found === undefined ? Effect.die(`missing ${name}`) : Effect.succeed(found);
            },
            loadServiceType: () => Effect.die("unused"),
            loadServiceFeature: () => Effect.die("unused"),
            loadAppFeature: () => Effect.die("unused"),
          }),
        ),
        Layer.succeed(StateStore, stateStore),
        PrivateFileAccessService.layer,
        BunFileSystem.layer,
      ),
    ),
  );
};

const observeWithModule = async (paths: ReturnType<typeof makeLandoPaths>, module: LandoPluginModule) => {
  const inventory = await Effect.runPromise(
    observeHostInventory().pipe(
      Effect.provide(makeRegistryLayer(module, paths)),
      Effect.provideService(PathsService, paths),
    ),
  );
  const { ownedResources } = projectListEntries(inventory);
  return {
    confirmedProviderIds: inventory.confirmedProviderIds.map(String),
    idleProviderIds: inventory.idleProviderIds.map(String),
    ownedResources,
  };
};

const observeProvider = async (
  paths: ReturnType<typeof makeLandoPaths>,
  options: Parameters<typeof makeRuntimeProvider>[0],
) => {
  const landoId = ProviderId.make("lando");
  const baseContrib = landoPlugin.runtimeProviders?.get(landoId);
  if (baseContrib === undefined) throw new Error("missing lando runtime provider contribution");
  const module = definePlugin({
    name: landoPlugin.name,
    manifest: landoPlugin.manifest,
    runtimeProviders: new Map([
      [
        landoId,
        {
          ...baseContrib,
          make: () => makeRuntimeProvider(options),
        },
      ],
    ]),
  });
  return observeWithModule(paths, module);
};

const socketTmp = process.platform === "win32" ? tmpdir() : "/tmp";

test
  .skipIf(process.platform === "win32")
  .each([
    "HTTP failure",
    "malformed JSON",
    "invalid inventory",
    "HTTP failure then endpoint disappears",
  ] as const)("list keeps runtime unknown after %s even with stopped-machine evidence", async (failure) => {
  const root = await mkdtemp(join(socketTmp, "lando-ep-"));
  const paths = makeLandoPaths({ userDataRoot: root });
  await mkdir(paths.runtimeRunDir, { recursive: true });
  let removal: Promise<void> | undefined;
  let requests = 0;
  const server = createServer(async (_request, response) => {
    requests += 1;
    if (failure === "HTTP failure then endpoint disappears") {
      removal ??= unlink(paths.providerSocketPath);
      await removal;
    }
    response.writeHead(failure === "malformed JSON" || failure === "invalid inventory" ? 200 : 503, {
      Connection: "close",
    });
    response.end(failure === "invalid inventory" ? "{}" : "invalid-json");
  });
  try {
    await new Promise<void>((resolve) => server.listen(paths.providerSocketPath, resolve));
    let inspections = 0;
    const evidence = await observeProvider(paths, {
      sanitizeAppliedPlan: stripHostProxyRunLando,
      platform: "darwin",
      arch: "arm64",
      runtimeBinDir: paths.runtimeBinDir,
      runtimeRunDir: paths.runtimeRunDir,
      runtimeStorageDir: paths.runtimeStorageDir,
      runtimeConfigDir: paths.runtimeConfigDir,
      providerSocketPath: paths.providerSocketPath,
      providerPidPath: paths.providerPidPath,
      podmanMachine: {
        inspect: Effect.sync(() => {
          inspections += 1;
          return "stopped" as const;
        }),
        create: Effect.void,
        start: Effect.void,
        stop: Effect.void,
        upgrade: Effect.void,
        teardown: Effect.void,
      },
    });
    expect(requests).toBeGreaterThan(0);
    expect(evidence).toMatchObject({ confirmedProviderIds: [], idleProviderIds: [], ownedResources: [] });
    expect(inspections).toBe(0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("an installed Linux runtime with an absent endpoint is unknown, never stopped", async () => {
  const root = await mkdtemp(join(socketTmp, "lando-sl-"));
  try {
    const paths = makeLandoPaths({ platform: "linux", userDataRoot: root });
    await mkdir(paths.runtimeBinDir, { recursive: true });
    await writeFile(join(paths.runtimeBinDir, ".runtime-installed-version"), "0.1.7");
    await writeFile(join(paths.runtimeBinDir, "podman"), "", { mode: 0o755 });
    const evidence = await observeWithModule(paths, landoPlugin);
    expect(evidence).toMatchObject({ confirmedProviderIds: [], idleProviderIds: [], ownedResources: [] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["stopped", "admitted", "previous-boot", "corrupt"] as const)(
  "Linux list discovery uses %s receipt evidence",
  async (state) => {
    const root = await mkdtemp(join(socketTmp, "lando-rc-"));
    try {
      const paths = makeLandoPaths({ platform: "linux", userDataRoot: root });
      await mkdir(paths.runtimeBinDir, { recursive: true });
      const pluginRoot = paths.pluginStateDir("@lando/provider-lando");
      await mkdir(pluginRoot, { recursive: true, mode: 0o700 });
      await writeFile(join(paths.runtimeBinDir, ".runtime-installed-version"), "0.1.7");
      await writeFile(join(paths.runtimeBinDir, "podman"), "", { mode: 0o755 });
      const bootId = await Effect.runPromise(readLinuxBootId());
      await writeFile(
        join(pluginRoot, RUNTIME_SHUTDOWN_KEY),
        state === "corrupt"
          ? "{"
          : JSON.stringify({
              version: 1,
              data: {
                generation: "g",
                bootId: state === "previous-boot" ? `${bootId}-previous` : bootId,
                state: state === "stopped" ? "stopped" : "admitted",
              },
            }),
        { mode: 0o600 },
      );
      const evidence = await observeWithModule(paths, landoPlugin);
      expect(evidence).toMatchObject({
        confirmedProviderIds: [],
        idleProviderIds: state === "stopped" || state === "previous-boot" ? ["lando"] : [],
        ownedResources: [],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
