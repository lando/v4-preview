import { expect, test } from "bun:test";
import { PluginLoadError } from "@lando/sdk/errors";
import { PluginManifest } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { Context, Effect, Layer, Schema } from "effect";
import { PluginContributionGraph } from "../../src/plugins/contribution-graph";
import * as PluginRegistryLayer from "../../src/plugins/registry";

test("attributes a retained import failure to the requested contribution without replacing its details", async () => {
  const pluginName = "@example/app-b";
  const id = "app-b.env";
  const manifest = Schema.decodeUnknownSync(PluginManifest)({
    name: pluginName,
    version: "1.0.0",
    api: 4,
    contributes: { serviceFeatures: [id] },
  });
  const cause = { code: "ENTRY_FAILED" };
  const loadFailure = new PluginLoadError({
    message: "Entry import failed.",
    pluginName,
    cause,
    remediation: "Repair the entry module.",
  });
  const graph = Layer.succeed(PluginContributionGraph, {
    plugins: [{ source: "app", manifest, loadFailure }],
    globalPlugins: [],
    certificateAuthorities: [],
    commands: [],
    hostContext: Context.empty(),
  });
  const registry = PluginRegistryLayer.layerWith({ app: false, user: false }, []).pipe(Layer.provide(graph));

  const result = await Effect.runPromise(
    PluginRegistry.use((service) => service.loadServiceFeature(id, "app-b")).pipe(
      Effect.result,
      Effect.provide(registry),
    ),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: loadFailure._tag,
      pluginName,
      message: expect.stringContaining(id),
      cause,
      remediation: loadFailure.remediation,
    },
  });
});
