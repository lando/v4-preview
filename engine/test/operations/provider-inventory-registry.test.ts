import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigError } from "@lando/sdk/errors";
import { GlobalConfig, ProviderId } from "@lando/sdk/schema";
import {
  ConfigService,
  HostEnvironment,
  PluginRegistry,
  RuntimeCwd,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { listApps } from "../../src/operations/list-apps.ts";
import { resolveProviderInventoryRegistry } from "../../src/operations/provider-inventory-registry.ts";
import { RuntimeLayerFactory } from "../../src/runtime/runtime-layer-factory.ts";
import type { LandoRuntimeOptions } from "../../src/runtime/runtime-options.ts";

const providerId = ProviderId.make("lando");
const pluginRegistry = PluginRegistry.of({
  list: Effect.succeed([]),
  load: () => Effect.die("unused"),
  loadServiceType: () => Effect.die("unused"),
  loadServiceFeature: () => Effect.die("unused"),
  loadAppFeature: () => Effect.die("unused"),
});

test("apps:list builds one provider inventory with discovery and no app discovery flag", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-provider-inventory-"));
  try {
    const config = Schema.decodeUnknownSync(GlobalConfig)({ userDataRoot: root });
    const captured: LandoRuntimeOptions[] = [];
    let listed = 0;
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.sync(() => {
        listed += 1;
        return [providerId];
      }),
    });
    const factory = Layer.succeed(
      RuntimeLayerFactory,
      RuntimeLayerFactory.of({
        make: <Services>(): Layer.Layer<Services, ConfigError> => Layer.effectContext(Effect.die("unused")),
        makeProviderInventory: (options) => {
          captured.push(options);
          return Layer.merge(
            Layer.succeed(RuntimeProviderRegistry, registry),
            Layer.succeed(PluginRegistry, pluginRegistry),
          );
        },
      }),
    );
    const layer = Layer.mergeAll(
      Layer.succeed(ConfigService, {
        load: Effect.succeed(config),
        get: (key) => Effect.succeed(config[key]),
      }),
      Layer.succeed(RuntimeCwd, root),
      Layer.succeed(HostEnvironment, {}),
      factory,
    );
    const result = await Effect.runPromise(listApps().pipe(Effect.provide(layer)));
    expect(result.apps).toEqual([]);
    expect(listed).toBe(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      bootstrap: "plugins",
      plugins: { policy: "discovery" },
    });
    expect(captured[0]?.plugins?.discovery).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("returns a registry already provided in the context without building one", async () => {
  const registry = makeTestRuntimeProviderRegistry({ list: Effect.succeed([]) });
  let built = 0;
  const factory = Layer.succeed(
    RuntimeLayerFactory,
    RuntimeLayerFactory.of({
      make: <Services>(): Layer.Layer<Services, ConfigError> => Layer.effectContext(Effect.die("unused")),
      makeProviderInventory: () => {
        built += 1;
        return Layer.merge(
          Layer.succeed(RuntimeProviderRegistry, registry),
          Layer.succeed(PluginRegistry, pluginRegistry),
        );
      },
    }),
  );
  const result = await Effect.runPromise(
    Effect.scoped(
      resolveProviderInventoryRegistry(
        { commandId: "apps:workspace:status", retryCommand: "lando workspace:status one" },
        {},
      ).pipe(Effect.provideService(RuntimeProviderRegistry, registry), Effect.provide(factory)),
    ),
  );
  expect(result).toBe(registry);
  expect(built).toBe(0);
});
