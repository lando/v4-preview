import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ContainerHelperAssetsLayer from "@lando/container-runtime/container-helper/assets";
import { makeRuntimeProviderRegistry } from "@lando/engine/providers/registry";
import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import { RuntimeLayerFactory } from "@lando/engine/runtime/runtime-layer-factory";
import { GlobalConfigSnapshot } from "@lando/engine/services/config";
import { makeLandoPaths } from "@lando/paths";
import { plugin as dockerPlugin } from "@lando/provider-docker";
import { plugin as podmanPlugin } from "@lando/provider-podman";
import { RedactionService } from "@lando/redaction/service";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  GlobalConfig,
  PluginManifest,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  ConfigService,
  ContainerHelperAssets,
  Downloader,
  EventService,
  HostEnvironment,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { makeTestRuntimeProvider } from "@lando/sdk/test";
import { type Context, DateTime, Effect, Layer, Result, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { resilientDoctorReport } from "../../src/cli/commands/doctor-bootstrap.ts";
import { HostDnsResolver } from "../../src/cli/commands/doctor-host-dns.ts";
import { makeLandoRuntime } from "../../src/runtime/layer.ts";
import { makeTestDownloader } from "../../src/testing/downloader.ts";
import { makeTestManagedFileStore } from "../../src/testing/managed-file.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const writeDockerContextConfig = (dir: string, name: string, host: string): string => {
  const metaDir = join(dir, "contexts", "meta", createHash("sha256").update(name).digest("hex"));
  mkdirSync(metaDir, { recursive: true });
  writeFileSync(
    join(metaDir, "meta.json"),
    JSON.stringify({ Name: name, Endpoints: { docker: { Host: host } } }),
  );
  writeFileSync(join(dir, "config.json"), JSON.stringify({ auths: {}, currentContext: name }));
  return dir;
};

const withProcessEnv = async (
  overrides: Readonly<Record<string, string | undefined>>,
  body: () => Promise<void>,
): Promise<void> => {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await body();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const makeDependencyLayer = (
  userDataRoot: string,
  modules: ReadonlyArray<LandoPluginModule> = [dockerPlugin, podmanPlugin],
) => {
  const config = Schema.decodeUnknownSync(GlobalConfig)({ telemetry: { enabled: false } });
  const load = Effect.succeed(config);
  const manifests = modules.map((mod) => mod.manifest);
  const paths = makeLandoPaths({ platform: "linux", userDataRoot, env: {} });
  const configService: Context.Service.Shape<typeof ConfigService> = ConfigService.of({
    load,
    get: (key) => Effect.map(load, (loadedConfig) => loadedConfig[key]),
  });
  const pluginRegistry: Context.Service.Shape<typeof PluginRegistry> = PluginRegistry.of({
    list: Effect.succeed(manifests),
    load: (name) => {
      const found = manifests.find((manifest) => manifest.name === name);
      return found === undefined ? Effect.die(`missing test plugin ${name}`) : Effect.succeed(found);
    },
    loadServiceType: () => Effect.die("unused"),
    loadServiceFeature: () => Effect.die("unused"),
    loadAppFeature: () => Effect.die("unused"),
  });
  const downloader = Effect.runSync(makeTestDownloader());
  const managedFiles = Effect.runSync(makeTestManagedFileStore());
  const stateStore = makeTestStateStore();
  const httpClient = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
  );
  const pathsLayer = Layer.succeed(PathsService, paths);
  return makeRuntimeProviderRegistry(modules, ownerOnlyFileAccess).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AppPlanSanitizer, AppPlanSanitizer.of({ sanitizeForPersistence: (plan) => plan })),
        Layer.succeed(ConfigService, configService),
        Layer.succeed(Downloader, Downloader.of(downloader.service)),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        ContainerHelperAssetsLayer.layerWith({ cacheRoot: join(userDataRoot, "helper-cache") }).pipe(
          Layer.provide(pathsLayer),
        ),
        Layer.succeed(ManagedFileService, managedFiles.service),
        pathsLayer,
        Layer.succeed(PluginRegistry, pluginRegistry),
        RedactionService.layer,
        Layer.succeed(StateStore, stateStore.service),
      ),
    ),
  );
};

const planFor = (provider: string, root: string): AppPlan => ({
  id: AppId.make(`env-${provider}`),
  name: `env-${provider}`,
  slug: `env-${provider}`,
  root: AbsolutePath.make(root),
  provider: ProviderId.make(provider),
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
    source: "host-environment.test",
    runtime: 4,
  },
  extensions: {},
});

describe("HostEnvironment provider invocation isolation (#2841)", () => {
  test("RuntimeProviderRegistry.select('docker') honors DOCKER_HOST from HostEnvironment over process.env", async () => {
    const root = tempDir("lando-host-env-docker-");
    const registryLayer = makeDependencyLayer(root);

    await withProcessEnv({ DOCKER_HOST: "unix:///tmp/process-docker.sock" }, async () => {
      const identity = await Effect.runPromise(
        Effect.gen(function* () {
          const registry = yield* RuntimeProviderRegistry;
          const provider = yield* registry.select(planFor("docker", root));
          return provider.runtimeIdentity;
        }).pipe(
          Effect.provideService(HostEnvironment, { DOCKER_HOST: "unix:///tmp/invocation-docker.sock" }),
          Effect.provide(registryLayer),
        ),
      );
      expect(identity).toBe("unix:///tmp/invocation-docker.sock");
    });
  });

  test("RuntimeProviderRegistry.select('docker') honors DOCKER_CONTEXT and DOCKER_CONFIG from HostEnvironment over process.env", async () => {
    const root = tempDir("lando-host-env-docker-ctx-");
    const procConfig = writeDockerContextConfig(
      tempDir("lando-docker-cfg-proc-"),
      "proc-ctx",
      "unix:///tmp/proc-context.sock",
    );
    const invConfig = writeDockerContextConfig(
      tempDir("lando-docker-cfg-inv-"),
      "inv-ctx",
      "unix:///tmp/inv-context.sock",
    );
    const registryLayer = makeDependencyLayer(root);

    await withProcessEnv(
      { DOCKER_HOST: undefined, DOCKER_CONFIG: procConfig, DOCKER_CONTEXT: "proc-ctx" },
      async () => {
        const identity = await Effect.runPromise(
          Effect.gen(function* () {
            const registry = yield* RuntimeProviderRegistry;
            const provider = yield* registry.select(planFor("docker", root));
            return provider.runtimeIdentity;
          }).pipe(
            Effect.provideService(HostEnvironment, { DOCKER_CONFIG: invConfig, DOCKER_CONTEXT: "inv-ctx" }),
            Effect.provide(registryLayer),
          ),
        );
        expect(identity).toBe("unix:///tmp/inv-context.sock");
      },
    );
  });

  test("RuntimeProviderRegistry.select('podman') honors LANDO_TEST_PODMAN_SOCKET and DOCKER_HOST from HostEnvironment", async () => {
    const root = tempDir("lando-host-env-podman-");
    const invPodmanSock = join(root, "inv-podman.sock");
    const invDockerHostSock = join(root, "inv-docker-host.sock");
    const startMockPodmanSocket = (socketPath: string) =>
      new Promise<ReturnType<typeof createServer>>((resolve) => {
        const server = createServer((req, res) => {
          res.setHeader("Content-Type", "application/json");
          if (req.url?.includes("/_ping") === true) {
            res.end("OK");
            return;
          }
          res.end(
            JSON.stringify({
              version: { Version: "6.0.0" },
              host: { os: "linux", arch: "amd64", cgroupVersion: "v2", security: { rootless: true } },
            }),
          );
        });
        server.listen(socketPath, () => resolve(server));
      });
    const serverA = await startMockPodmanSocket(invPodmanSock);
    const serverB = await startMockPodmanSocket(invDockerHostSock);
    const registryLayer = makeDependencyLayer(root);

    try {
      await withProcessEnv(
        {
          LANDO_TEST_PODMAN_SOCKET: join(root, "proc-podman-missing.sock"),
          DOCKER_HOST: `unix://${join(root, "proc-docker-missing.sock")}`,
        },
        async () => {
          const [fromTestSocket, fromDockerHost] = await Effect.runPromise(
            Effect.gen(function* () {
              const registry = yield* RuntimeProviderRegistry;
              const first = yield* registry
                .select(planFor("podman", root))
                .pipe(Effect.provideService(HostEnvironment, { LANDO_TEST_PODMAN_SOCKET: invPodmanSock }));
              const second = yield* registry
                .select(planFor("podman", root))
                .pipe(Effect.provideService(HostEnvironment, { DOCKER_HOST: `unix://${invDockerHostSock}` }));
              return [first.runtimeIdentity, second.runtimeIdentity] as const;
            }).pipe(Effect.provide(registryLayer)),
          );
          expect(fromTestSocket).toBe(`unix://${invPodmanSock}`);
          expect(fromDockerHost).toBe(`unix://${invDockerHostSock}`);
        },
      );
    } finally {
      await new Promise<void>((resolve) => serverA.close(() => resolve()));
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
    }
  });

  test("resilientDoctorReport({ env }) propagates HostEnvironment into provider diagnostics over process.env", async () => {
    await import("../../src/runtime/bundled-plugins.ts");
    const runtime = makeLandoRuntime({
      bootstrap: "none",
      configSources: { user: false, env: false },
    });

    await withProcessEnv(
      {
        LANDO_PROVIDER: "podman",
        DOCKER_HOST: "unix:///tmp/doctor-process-docker.sock",
      },
      async () => {
        const report = await Effect.runPromise(
          resilientDoctorReport({
            sections: ["provider"],
            flagProviderId: "docker",
            platform: "linux",
            env: { DOCKER_HOST: "unix:///tmp/doctor-invocation-docker.sock" },
          }).pipe(
            Effect.provide(runtime),
            Effect.provideService(
              HostDnsResolver,
              HostDnsResolver.of({ lookup: () => Effect.succeed(["127.0.0.1"]) }),
            ),
          ),
        );
        const endpointCheck = report.checks.find((check) => check.name === "docker-endpoint");
        expect(endpointCheck).toBeDefined();
        expect(endpointCheck?.context.endpoint).toBe("unix:///tmp/doctor-invocation-docker.sock");
      },
    );
  });

  test("per-select HostEnvironment redacts invocation-only secrets in provider errors and retains ContainerHelperAssets env on deferred calls", async () => {
    const root = tempDir("lando-host-env-select-scope-");
    const helperDirProcess = join(root, "helper-proc");
    const helperDirSelect = join(root, "helper-select");
    mkdirSync(join(helperDirProcess, "linux-x64"), { recursive: true });
    mkdirSync(join(helperDirSelect, "linux-x64"), { recursive: true });
    writeFileSync(join(helperDirProcess, "linux-x64", "lando-container-helper"), "from-process-env");
    writeFileSync(join(helperDirSelect, "linux-x64", "lando-container-helper"), "from-select-env");

    const pluginId = ProviderId.make("custom-env");
    const manifest = Schema.decodeUnknownSync(PluginManifest)({
      name: "@example/custom-env",
      version: "1.0.0",
      api: 4,
      contributes: { providers: ["custom-env"] },
    });
    const module: LandoPluginModule = {
      name: "@example/custom-env",
      manifest,
      runtimeProviders: new Map([
        [
          pluginId,
          {
            id: pluginId,
            appliedStateInventory: () => Effect.succeed({ plans: [], unreadable: [] }),
            readAppliedPlanStrict: () => Effect.succeed(undefined),
            make: () =>
              Effect.gen(function* () {
                const assets = yield* ContainerHelperAssets;
                return {
                  ...makeTestRuntimeProvider(),
                  id: pluginId,
                  list: () =>
                    Effect.fail(
                      new ProviderUnavailableError({
                        providerId: "custom-env",
                        operation: "list",
                        message: "failed auth using secret-from-select-only",
                        remediation: "Retry cleanly.",
                      }),
                    ),
                  exec: () =>
                    assets.resolve({ os: "linux", arch: "x64" }).pipe(
                      Effect.map((artifact) => ({
                        exitCode: 0,
                        stdout: readFileSync(artifact.path, "utf8"),
                        stderr: "",
                      })),
                      Effect.orDie,
                    ),
                };
              }),
          },
        ],
      ]),
    };

    const registryLayer = makeDependencyLayer(root, [module]);

    await withProcessEnv(
      {
        MY_INVOCATION_ONLY_SECRET: undefined,
        LANDO_CONTAINER_HELPER_DIR: helperDirProcess,
      },
      async () => {
        const [listResult, execResult] = await Effect.runPromise(
          Effect.gen(function* () {
            const registry = yield* RuntimeProviderRegistry;
            const selected = yield* registry.select(planFor("custom-env", root)).pipe(
              Effect.provideService(HostEnvironment, {
                MY_INVOCATION_ONLY_SECRET: "secret-from-select-only",
                LANDO_CONTAINER_HELPER_DIR: helperDirSelect,
              }),
            );
            // Execute both provider methods AFTER leaving select()'s HostEnvironment scope.
            const failedList = yield* selected.list({}).pipe(Effect.result);
            const execOut = yield* selected.exec(
              { app: AppId.make("app"), service: ServiceName.make("web") },
              { command: ["echo"] },
            );
            return [failedList, execOut] as const;
          }).pipe(Effect.provide(registryLayer)),
        );

        expect(Result.isFailure(listResult)).toBe(true);
        if (Result.isFailure(listResult)) {
          expect(listResult.failure.message).not.toContain("secret-from-select-only");
          expect(listResult.failure.message).toContain("[redacted]");
        }
        expect(execResult.stdout).toBe("from-select-env");
      },
    );
  });

  test("makeProviderInventory reuses MinimalRuntimeContext when snapshot is supplied and rebuilds when omitted", async () => {
    const root = tempDir("lando-inventory-minimal-");
    const overrideRoot = tempDir("lando-inventory-override-");
    const env = { ...process.env, HOME: root };
    const runtimeLayer = makeLandoRuntime({
      bootstrap: "minimal",
      configSources: { user: false, env: false },
      config: {
        telemetry: { enabled: false },
        userDataRoot: root,
        userCacheRoot: root,
        userConfRoot: join(root, "conf"),
        systemPluginRoot: join(root, "sys"),
      },
    });

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const factory = yield* RuntimeLayerFactory;
        const snapshot = yield* GlobalConfigSnapshot;
        const outerEventService = yield* EventService;
        const outerPaths = yield* PathsService;
        if (factory.makeProviderInventory === undefined) {
          throw new Error("expected RuntimeLayerFactory.makeProviderInventory");
        }

        const reusedLayer = factory.makeProviderInventory(
          cliRuntimeOptions({ bootstrap: "plugins", plugins: { policy: "discovery" } }, env),
          snapshot,
        );
        const reused = yield* Effect.all({ eventService: EventService, paths: PathsService }).pipe(
          Effect.provide(reusedLayer),
        );

        const rebuiltLayer = factory.makeProviderInventory(
          cliRuntimeOptions(
            {
              bootstrap: "plugins",
              plugins: { policy: "discovery" },
              config: {
                telemetry: { enabled: false },
                userDataRoot: overrideRoot,
                userCacheRoot: overrideRoot,
                userConfRoot: join(overrideRoot, "conf"),
                systemPluginRoot: join(overrideRoot, "sys"),
              },
            },
            env,
          ),
          undefined,
        );
        const rebuilt = yield* Effect.all({ eventService: EventService, paths: PathsService }).pipe(
          Effect.provide(rebuiltLayer),
        );

        return {
          sameEventService: reused.eventService === outerEventService,
          samePathsService: reused.paths === outerPaths,
          rebuiltEventDiffers: rebuilt.eventService !== outerEventService,
          rebuiltRoot: rebuilt.paths.roots.userDataRoot,
        };
      }).pipe(Effect.provide(runtimeLayer)),
    );

    expect(outcome.sameEventService).toBe(true);
    expect(outcome.samePathsService).toBe(true);
    expect(outcome.rebuiltEventDiffers).toBe(true);
    expect(outcome.rebuiltRoot).toBe(overrideRoot);
  });
});
