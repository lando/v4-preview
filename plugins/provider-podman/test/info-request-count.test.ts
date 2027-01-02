import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeRuntimeProviderRegistry } from "@lando/engine/providers/registry";
import { withOperationScope } from "@lando/engine/runtime/operation-scope";
import { makeTestDownloader } from "@lando/engine/testing/downloader";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { PluginLoadError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, GlobalConfig, ProviderId, appliedPlanRecord } from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  ConfigService,
  ContainerHelperAssets,
  Downloader,
  HostEnvironment,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { manifest, plugin } from "../src/index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("reads info and the identity marker once per Podman selection scope", async () => {
  if (process.platform === "win32") return;

  // Given a real Unix socket answering Podman's /libpod/info and counting requests.
  const dir = mkdtempSync(join(tmpdir(), "lando-podman-info-count-"));
  tempDirs.push(dir);
  const socketPath = join(dir, "podman.sock");
  let infoRequests = 0;
  let markerRequests = 0;
  let markerUuid = "c58cacbb-4dbe-4f0b-bd86-8dc9bf9a390c";
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      if (!buffer.includes("\r\n\r\n")) return;
      const firstLine = buffer.slice(0, buffer.indexOf("\r\n"));
      let body: string;
      if (firstLine.includes("/libpod/info")) {
        infoRequests += 1;
        body = JSON.stringify({
          version: { Version: "6.0.2" },
          host: { arch: "amd64", hostname: "bench-host", security: { rootless: true } },
          store: { graphRoot: "/var/lib/containers/storage" },
        });
      } else if (/^GET \S*\/volumes\/lando-storage-identity-v1 /u.test(firstLine)) {
        markerRequests += 1;
        body = JSON.stringify({
          Name: "lando-storage-identity-v1",
          Driver: "local",
          Options: {},
          Labels: { "dev.lando.storage-identity-version": "1", "dev.lando.storage-identity": markerUuid },
        });
      } else {
        socket.end("HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
      }
      socket.end(
        `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));

  try {
    const providerId = ProviderId.make("podman");
    const plan = makeAppPlanFixture({
      id: AppId.make("info-count-app"),
      name: "info-count-app",
      slug: "info-count-app",
      root: AbsolutePath.make(dir),
      provider: providerId,
      services: {},
    });
    const config = Schema.decodeUnknownSync(GlobalConfig)({ defaultProvider: "podman" });
    const load = Effect.succeed(config);
    const unsupported = (name: string) =>
      Effect.fail(
        new PluginLoadError({
          message: "unused",
          pluginName: name,
          remediation: "Install or register the plugin, then retry.",
        }),
      );
    const pathsStub = PathsService.of({
      platform: "linux",
      roots: {
        userDataRoot: dir,
        userConfRoot: dir,
        userCacheRoot: dir,
        systemPluginRoot: dir,
      },
      pluginsDir: join(dir, "plugins"),
      projectPluginsDir: join(dir, "project-plugins"),
      pluginStateDir: (name) => join(dir, "plugin-state", name.replace(/[^a-z0-9.-]/gi, "_")),
      appPluginsDir: (appId) => join(dir, "apps", appId, "plugins"),
      binDir: join(dir, "bin"),
      installRecordFile: join(dir, "install.json"),
      keysDir: join(dir, "keys"),
      certsDir: join(dir, "certs"),
      runtimeDir: join(dir, "runtime"),
      runtimeBinDir: join(dir, "runtime", "bin"),
      runtimeRunDir: join(dir, "runtime", "run"),
      runtimeStorageDir: join(dir, "runtime", "storage"),
      runtimeConfigDir: join(dir, "runtime", "config"),
      hostProxyRunRoot: join(dir, "host-proxy"),
      hostProxyRunDir: (appId) => join(dir, "host-proxy", appId),
      agentRelayRunDir: (kind, appId) => join(dir, "agent-relay", kind, appId),
      providerSocketPath: socketPath,
      providerPidPath: join(dir, "runtime", "podman.pid"),
      globalAppRoot: join(dir, "global"),
      snapshotsDir: join(dir, "snapshots"),
      checkpointsDir: join(dir, "checkpoints"),
      ownerSnapshotsDir: (ownerKey) => join(dir, "snapshots", ownerKey),
      managedFileLedger: (appId) => join(dir, "managed-files", appId),
      scratchDir: join(dir, "scratch"),
      tunnelRunDir: join(dir, "tunnels"),
      shellHistoryFile: (appName) => join(dir, "history", appName),
      fileSyncSessionsDir: join(dir, "file-sync"),
      logsDir: join(dir, "logs"),
      toolDownloadsDir: (toolId) => join(dir, "tools", toolId),
      transferStagingDir: join(dir, "transfer"),
      appCacheDir: (appName) => join(dir, "cache", appName),
      appPlanCacheFile: (appName) => join(dir, "cache", appName, "plan.bin"),
      systemPluginsDir: join(dir, "system-plugins"),
      configFile: join(dir, "config.yml"),
      configDir: dir,
      userIncludesDir: join(dir, "includes"),
      globalConfigFile: join(dir, "global-config.yml"),
      pluginTrustFile: join(dir, "plugin-trust.json"),
    });
    const managedFileStub = ManagedFileService.of({
      plan: () => Effect.die("unused managed-file plan"),
      apply: () => Effect.die("unused managed-file apply"),
      remove: () => Effect.die("unused managed-file remove"),
    });
    const dependencies = Layer.mergeAll(
      Layer.succeed(
        ConfigService,
        ConfigService.of({ load, get: (key) => Effect.map(load, (value) => value[key]) }),
      ),
      Layer.succeed(
        PluginRegistry,
        PluginRegistry.of({
          list: Effect.succeed([manifest]),
          load: unsupported,
          loadServiceType: unsupported,
          loadServiceFeature: unsupported,
          loadAppFeature: unsupported,
        }),
      ),
      Layer.succeed(Downloader, Effect.runSync(makeTestDownloader()).service),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null)))),
      ),
      Layer.succeed(
        ContainerHelperAssets,
        ContainerHelperAssets.of({
          locate: () => Effect.die("unused helper"),
          resolve: () => Effect.die("unused helper"),
        }),
      ),
      Layer.succeed(ManagedFileService, managedFileStub),
      Layer.succeed(PathsService, pathsStub),
      Layer.succeed(StateStore, makeTestStateStore().service),
      Layer.succeed(
        AppPlanSanitizer,
        AppPlanSanitizer.of({ sanitizeForPersistence: (value) => appliedPlanRecord(value) }),
      ),
    );
    const registryLayer = makeRuntimeProviderRegistry([plugin], {
      enforce: async () => undefined,
      verify: async () => undefined,
    }).pipe(Layer.provide(dependencies));

    // When a single command scope selects the podman provider five times, then the engine's store changes, then a second scope selects it.
    const env = { LANDO_TEST_PODMAN_SOCKET: socketPath };
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* RuntimeProviderRegistry;
        const firstScope = yield* withOperationScope(
          Effect.gen(function* () {
            const first = yield* registry.select(providerId);
            yield* registry.select(plan);
            yield* registry.select(providerId);
            yield* registry.select(plan);
            const fifth = yield* registry.select(providerId);
            return {
              first: first.engineIdentity?.fingerprint,
              fifth: fifth.engineIdentity?.fingerprint,
              requestsAfterFirstScope: infoRequests,
              markerRequestsAfterFirstScope: markerRequests,
            };
          }),
        );
        markerUuid = "32f5a63e-1ffc-40ec-9823-52c4bdb13531";
        const secondScope = yield* withOperationScope(
          Effect.gen(function* () {
            const next = yield* registry.select(providerId);
            yield* registry.select(plan);
            return {
              next: next.engineIdentity?.fingerprint,
              requestsAfterSecondScope: infoRequests,
              markerRequestsAfterSecondScope: markerRequests,
            };
          }),
        );
        return { firstScope, secondScope };
      }).pipe(Effect.provideService(HostEnvironment, env), Effect.provide(registryLayer)),
    );

    // Then the first scope issued exactly one GET /libpod/info, and the second scope observed the restarted engine.
    expect(result.firstScope.requestsAfterFirstScope).toBe(1);
    expect(result.firstScope.markerRequestsAfterFirstScope).toBe(1);
    expect(result.firstScope.first).toBeDefined();
    expect(result.firstScope.fifth).toBe(result.firstScope.first);
    expect(result.secondScope.requestsAfterSecondScope).toBe(2);
    expect(result.secondScope.markerRequestsAfterSecondScope).toBe(2);
    expect(result.secondScope.next).toBeDefined();
    expect(result.secondScope.next).not.toBe(result.firstScope.first);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
