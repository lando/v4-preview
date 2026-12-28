import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import { observeHostInventory } from "@lando/engine/operations/host-inventory";
import { makeRuntimeProviderRegistry } from "@lando/engine/providers/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeLandoPaths } from "@lando/paths";
import {
  plugin as landoPlugin,
  makeRuntimeProvider,
  makeSystemPodmanMachineRunner,
} from "@lando/provider-lando";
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

const textStream = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });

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

const socketTmp = process.platform === "win32" ? tmpdir() : "/tmp";

for (const platform of ["darwin", "win32"] as const) {
  test.each(["stopped", "running", "starting", "unreadable"] as const)(
    `${platform} list uses read-only machine evidence for %s`,
    async (state) => {
      const root = await mkdtemp(join(socketTmp, "lando-ms-"));
      try {
        const paths = makeLandoPaths({ userDataRoot: root });
        let inspections = 0;
        const machine = makeSystemPodmanMachineRunner("podman", "lando", platform, (argv) => {
          if (argv.slice(1).join(" ") !== "machine inspect lando") {
            throw new Error(`list must not mutate a machine: ${argv.join(" ")}`);
          }
          inspections += 1;
          return {
            stdout: textStream(JSON.stringify([{ State: state }])),
            stderr: null,
            exited: Promise.resolve(state === "unreadable" ? 1 : 0),
          };
        });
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
                make: () =>
                  makeRuntimeProvider({
                    sanitizeAppliedPlan: stripHostProxyRunLando,
                    platform,
                    arch: platform === "darwin" ? "arm64" : "x64",
                    env: { HOME: root, CONTAINER_HOST: "foreign-runtime" },
                    runtimeBinDir: paths.runtimeBinDir,
                    runtimeRunDir: paths.runtimeRunDir,
                    runtimeStorageDir: paths.runtimeStorageDir,
                    runtimeConfigDir: paths.runtimeConfigDir,
                    providerSocketPath: paths.providerSocketPath,
                    providerPidPath: paths.providerPidPath,
                    podmanApiFactory: () =>
                      makePodmanApiClient(join(root, "missing.sock"), {
                        providerId: landoId,
                        remediation: "Inspect the runtime.",
                        env: {},
                      }),
                    podmanMachine: machine,
                  }),
              },
            ],
          ]),
        });
        const inventory = await Effect.runPromise(
          observeHostInventory().pipe(
            Effect.provide(makeRegistryLayer(module, paths)),
            Effect.provideService(PathsService, paths),
          ),
        );
        expect(inspections).toBe(1);
        expect(inventory.idleProviderIds).toEqual(state === "stopped" ? [landoId] : []);
        expect(inventory.confirmedProviderIds).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}
