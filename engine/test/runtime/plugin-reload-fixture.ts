import { spyOn } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { makeLandoPaths } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
import { Context, Deferred, Effect, Layer } from "effect";

import { loadInstalledPlugin } from "../../src/plugins/installed-plugin-loader.ts";
import * as ModuleCache from "../../src/plugins/module-cache.ts";
import { makeAppGenerations } from "../../src/runtime/app-generations.ts";

export const before = "before";
export const after = "changed implementation";

export interface PluginFixture {
  readonly app: string;
  readonly plugin: string;
  readonly entry: string;
  readonly registry: string;
  readonly pluginsDir: string;
}

/** An app selecting one user plugin whose entry exports `value`. */
export const withPlugin = async (run: (fixture: PluginFixture) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-generation-reload-"));
  const app = join(root, "app");
  const plugin = join(root, "plugin");
  const entry = join(plugin, "index.ts");
  const pluginsDir = join(root, "installed");
  const registry = join(pluginsDir, "registry.json");
  try {
    for (const path of [app, plugin, pluginsDir]) await mkdir(path);
    await writeFile(join(app, ".lando.yml"), "name: generation\n");
    await writeFile(
      join(plugin, "package.json"),
      JSON.stringify({
        landoPlugin: { name: "@example/reload", version: "1.0.0", api: 4, entry: "index.ts" },
      }),
    );
    await writeFile(entry, `export const value = "${before}";`);
    await writeFile(
      registry,
      JSON.stringify({ "@example/reload": { name: "@example/reload", version: "1.0.0", path: plugin } }),
    );
    await run({ app, plugin, entry, registry, pluginsDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

export const importValue = (plugin: string) =>
  Effect.promise(async () => (await loadInstalledPlugin(plugin)).module?.value);

export interface ValueRecord {
  readonly key: string;
  readonly context: Context.Context<unknown>;
  readonly value: unknown;
}

/** The generation cache over the fixture app; each record projects the plugin's `value`. */
export const openGeneration = (
  fixture: Pick<PluginFixture, "app" | "plugin" | "pluginsDir">,
  resources: Layer.Layer<never> = Layer.empty,
  refresh: (record: ValueRecord) => Effect.Effect<ValueRecord> = Effect.succeed,
) =>
  Effect.map(
    makeAppGenerations({
      policy: {
        discovery: { bundled: false, system: false, user: true, app: false, disable: [] },
        manifests: [],
        externalImports: true,
      },
      host: Context.make(PathsService, { ...makeLandoPaths(), pluginsDir: fixture.pluginsDir }),
      build: () => resources,
      project: ({ key, context }) =>
        Effect.map(importValue(fixture.plugin), (value) => ({
          key,
          context: Context.makeUnsafe<unknown>(context.mapUnsafe),
          value,
        })),
      refresh,
    }),
    (apps) => withAppDiscovery(fixture.app, apps.acquire(fixture.app)),
  );

/**
 * Observe the first reload drain of caches opened in the surrounding scope: the deferred holds
 * that drain's barrier as soon as the drain is entered.
 */
export const observeDrain = Effect.gen(function* () {
  const drain = yield* Deferred.make<Promise<void>>();
  const register = ModuleCache.registerPluginReloadDrain;
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      spyOn(ModuleCache, "registerPluginReloadDrain").mockImplementation((callback) =>
        register((previous) => {
          const barrier = callback(previous);
          Deferred.doneUnsafe(drain, Effect.succeed(barrier));
          return barrier;
        }),
      ),
    ),
    (observe) => Effect.sync(() => observe.mockRestore()),
  );
  return drain;
});

/** Whether the barrier is still pending once already-queued work has run. */
export const drainState = (barrier: Promise<void>) =>
  Effect.promise(() =>
    Promise.race([barrier.then(() => "drained"), Promise.resolve().then(() => "pending")]),
  );
