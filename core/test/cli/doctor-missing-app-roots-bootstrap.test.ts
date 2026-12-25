import { expect, test } from "bun:test";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { RuntimeLayerFactory } from "@lando/engine/runtime/runtime-layer-factory";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  GlobalConfig,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import { ConfigService, FileSystem, PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Schema } from "effect";
import { resilientDoctorReport } from "../../src/cli/commands/doctor-bootstrap";

test.each([false, true])(
  "safe-mode doctor reports missing roots without automatic teardown, fix=%s",
  async (fix) => {
    let mutations = 0;
    const provider = {
      ...TestRuntimeProvider,
      bringDown: () =>
        Effect.sync(() => {
          mutations += 1;
          return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
        }),
      removeVolume: () =>
        Effect.sync(() => {
          mutations += 1;
          return { outcome: "removed" as const };
        }),
    };
    const config = Schema.decodeUnknownSync(GlobalConfig)({});
    // This runtime owns every durable record the report may read. Without its own store the
    // report also reads the process-wide one, where another test's leftover start journal
    // shows up as a second missing app root.
    const store = makeTestStateStore();
    const env = { LANDO_USER_DATA_ROOT: "/local-data" };
    const paths = makeLandoPaths({ env });
    const runtime = Layer.mergeAll(
      store.layer,
      PrivateFileAccessService.layer,
      Layer.succeed(
        ConfigService,
        ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
      ),
      PluginRegistryLayer.layerWith({ user: false }),
      Layer.succeed(PathsService, paths),
      Layer.effect(
        FileSystem,
        Effect.map(FileSystem, (fs) => ({ ...fs, exists: () => Effect.succeed(false) })),
      ).pipe(Layer.provide(BunFileSystem.layer)),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make(provider.id)]),
          select: () => Effect.succeed(provider),
          observeRuntime: Effect.succeed([
            {
              providerId: ProviderId.make(provider.id),
              runtimeObservation: { state: "running" },
              appliedPlans: [],
              volumes: [],
              services: [
                {
                  app: AppId.make("gone"),
                  appRoot: AbsolutePath.make("/apps/gone"),
                  service: ServiceName.make("web"),
                  providerId: ProviderId.make(provider.id),
                  status: "running",
                  containerId: "observed-container",
                  labels: { [LANDO_DATA_ROOT_LABEL]: paths.roots.userDataRoot },
                  publications: { status: "unknown" },
                },
              ],
            },
          ]),
        }),
      ),
    );
    const report = await Effect.runPromise(
      resilientDoctorReport({ env, fix }).pipe(
        Effect.provideService(RuntimeLayerFactory, RuntimeLayerFactory.of({ make: () => runtime })),
      ),
    );
    const checks = report.checks.filter(
      (check) => check.section === "missing-app-roots" && check.name === "missing-app-root",
    );
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({
      context: { appRoot: "/apps/gone" },
      status: "warn",
      recovery: "manual",
      solutions: [{ kind: "manual", command: "lando apps:gc --prune --volumes" }],
    });
    expect(mutations).toBe(0);
  },
);
