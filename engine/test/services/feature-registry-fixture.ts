import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import { GlobalConfig } from "@lando/sdk/schema";
import { ConfigService, type PluginRegistry } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry";

export const manifestFor = (name: string, contributes: unknown) => ({
  name,
  version: "1.0.0",
  api: 4,
  entry: "index.mjs",
  contributes,
});

export const writeRegistry = async (
  root: string,
  plugins: readonly {
    readonly name: string;
    readonly contributes: unknown;
    readonly body: string;
    readonly linked?: true;
  }[],
) => {
  await mkdir(root, { recursive: true });
  const records = [];
  for (const [index, plugin] of plugins.entries()) {
    const path = join(root, `plugin-${index}`);
    const packagePath = plugin.linked ? `${path}-source` : path;
    await mkdir(packagePath);
    const manifest = manifestFor(plugin.name, plugin.contributes);
    await writeFile(join(packagePath, "package.json"), JSON.stringify({ landoPlugin: manifest }));
    await writeFile(
      join(packagePath, "index.mjs"),
      `import { Effect, Schema } from ${JSON.stringify(import.meta.resolve("effect"))};\n${plugin.body}`,
    );
    if (plugin.linked) await symlink(packagePath, path, "junction");
    records.push([
      plugin.name,
      {
        name: plugin.name,
        version: manifest.version,
        path,
        ...(plugin.linked ? { source: "linked", linkedPath: packagePath } : {}),
      },
    ]);
  }
  await writeFile(join(root, "registry.json"), JSON.stringify(Object.fromEntries(records)));
};

export const withRegistry = async <A, E>(
  setup: (root: string) => Promise<void>,
  effect: Effect.Effect<A, E, PluginRegistry>,
  bundled: readonly LandoPluginModule[] = [],
) => {
  const root = await mkdtemp(join(tmpdir(), "lando-feature-registry-"));
  try {
    await writeFile(join(root, ".lando.yml"), "name: feature-registry\n");
    await setup(root);
    const config = Schema.decodeUnknownSync(GlobalConfig)({ userDataRoot: root });
    const layer = PluginRegistryLayer.layerWith({}, bundled).pipe(
      Layer.provide(
        Layer.succeed(ConfigService, {
          load: Effect.succeed(config),
          get: (key) => Effect.succeed(config[key]),
        }),
      ),
    );
    return await Effect.runPromise(withDiscoveryCwd(root, effect).pipe(Effect.provide(layer)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
