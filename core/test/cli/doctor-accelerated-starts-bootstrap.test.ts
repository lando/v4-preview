import { expect, test } from "bun:test";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { RuntimeLayerFactory } from "@lando/engine/runtime/runtime-layer-factory";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeLandoPaths } from "@lando/paths";
import { GlobalConfig, ProviderId } from "@lando/sdk/schema";
import { ConfigService, FileSystem, PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Schema } from "effect";
import { resilientDoctorReport } from "../../src/cli/commands/doctor-bootstrap";

test("safe-mode doctor inventories the state store supplied by its provider runtime", async () => {
  // Given a provider runtime with one isolated retained journal.
  const store = makeTestStateStore();
  const key = `${"b".repeat(64)}.json`;
  const bucket = await Effect.runPromise(
    store.service.open({
      root: "userData",
      namespace: "accelerated-starts",
      key,
      schema: Schema.Unknown,
      version: 1,
    }),
  );
  await Effect.runPromise(
    bucket.set({
      attemptId: "runtime-attempt",
      appId: "runtime-app",
      appRoot: "/apps/runtime",
      providerId: "test",
      engineId: "mutagen",
      mountPlanDigest: "digest",
      phase: "apply-intent",
      sessions: [],
      targets: [],
    }),
  );
  const fsLayer = Layer.effect(
    FileSystem,
    Effect.map(FileSystem, (fs) => ({
      ...fs,
      readDir: () => Effect.succeed([key]),
      // The journal's app root still exists, so doctor reports it as an open start.
      exists: (path: string) => (path === "/apps/runtime" ? Effect.succeed(true) : fs.exists(path)),
    })),
  ).pipe(Layer.provide(BunFileSystem.layer));
  const config = Schema.decodeUnknownSync(GlobalConfig)({});
  const runtime = Layer.mergeAll(
    PrivateFileAccessService.layer,
    Layer.succeed(
      ConfigService,
      ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
    ),
    store.layer,
    fsLayer,
    PluginRegistryLayer.layerWith({ user: false }),
    Layer.succeed(PathsService, makeLandoPaths({ env: {} })),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make(TestRuntimeProvider.id)]),
      }),
    ),
  );
  // When the safe-mode entry point builds the runtime and collects its report.
  const report = await Effect.runPromise(
    resilientDoctorReport({ env: {} }).pipe(
      Effect.provideService(RuntimeLayerFactory, RuntimeLayerFactory.of({ make: () => runtime })),
    ),
  );
  // Then exactly the injected journal is reported, not journals from the ambient home.
  const checks = report.checks.filter(
    (check) => check.section === "accelerated-starts" && check.name === "accelerated-start",
  );
  expect(checks).toHaveLength(1);
  expect(checks[0]?.context).toMatchObject({
    appId: "runtime-app",
    attemptId: "runtime-attempt",
    journalPath: bucket.path,
  });
});
