import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import { type LandoPluginModule, definePlugin } from "@lando/sdk/plugins";
import { GlobalConfig, PluginManifest } from "@lando/sdk/schema";
import { ConfigService, PluginRegistry } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { loadServiceFeatures } from "../../src/planner/service-feature-input";
import * as PluginRegistryLayer from "../../src/plugins/registry";

const id = "app-b.env";
const requestedBy = "app-b";
const pluginName = "@example/app-b";
const featureValue = `{ id: "${id}", priority: 10, apply: () => Effect.void }`;
type Kind = "serviceFeatures" | "appFeatures" | "serviceTypes";

const manifestFor = (name: string, contributes: unknown) => ({
  name,
  version: "1.0.0",
  api: 4,
  entry: "index.mjs",
  contributes,
});

const entry = (kind: Kind, value: string) =>
  `export const ${kind} = new Map([[${JSON.stringify(id)}, ${value}]]);`;

const writeRegistry = async (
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

const withRegistry = async <A, E>(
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

const loadFeature = PluginRegistry.use((registry) => registry.loadServiceFeature(id, requestedBy));

test("reports the requesting service type for a missing service feature", async () => {
  const loaded = await Effect.runPromise(
    PluginRegistry.use((registry) =>
      loadServiceFeatures(registry, {
        baseDefaultIds: [],
        featureRefs: [{ id }],
        serviceTypeId: requestedBy,
      }),
    ).pipe(Effect.result, Effect.provide(PluginRegistryLayer.layerWith({ app: false, user: false }, []))),
  );
  expect(loaded).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "PluginLoadError", pluginName: "@lando/core", cause: { id, requestedBy } },
  });
});

test("loads service features from linked user plugins", async () => {
  const feature = await withRegistry(
    (root) =>
      writeRegistry(join(root, "plugins"), [
        {
          name: pluginName,
          contributes: { serviceFeatures: [id] },
          body: entry("serviceFeatures", featureValue),
          linked: true,
        },
      ]),
    loadFeature,
  );
  expect(feature.id).toBe(id);
  expect(feature.priority).toBe(10);
});

test("loads a bundled feature before an external feature with the same id", async () => {
  const feature = { id, priority: 50, apply: () => Effect.void };
  const manifest = Schema.decodeUnknownSync(PluginManifest)(
    manifestFor("@example/bundled", { serviceFeatures: [id] }),
  );
  const loaded = await withRegistry(
    (root) =>
      writeRegistry(join(root, "plugins"), [
        {
          name: pluginName,
          contributes: { serviceFeatures: [id] },
          body: entry("serviceFeatures", featureValue),
        },
      ]),
    loadFeature,
    [definePlugin({ name: manifest.name, manifest, serviceFeatures: new Map([[id, feature]]) })],
  );
  expect(loaded).toBe(feature);
});

test("uses the first valid external contribution after same-name source overrides", async () => {
  const feature = await withRegistry(async (root) => {
    const plugin = (name: string, priority: string) => ({
      name,
      contributes: { serviceFeatures: [id] },
      body: entry("serviceFeatures", `{ ...${featureValue}, priority: ${priority} }`),
    });
    await writeRegistry(join(root, "plugins"), [
      plugin("@example/broken", "NaN"),
      plugin(pluginName, "10"),
      plugin("@example/other", "20"),
    ]);
    await writeRegistry(join(root, ".lando", "plugins"), [plugin(pluginName, "30")]);
  }, loadFeature);
  expect(feature.priority).toBe(30);
});

test.each([
  { name: "a missing export", requirement: "export", body: "export {};" },
  { name: "an undeclared export", requirement: "manifest", body: entry("serviceFeatures", featureValue) },
  {
    name: "a mismatched id",
    requirement: "id",
    body: entry("serviceFeatures", `{ ...${featureValue}, id: "other" }`),
  },
  {
    name: "a missing priority",
    requirement: "priority",
    body: entry("serviceFeatures", `{ id: "${id}", apply: () => Effect.void }`),
  },
  {
    name: "NaN priority",
    requirement: "priority",
    body: entry("serviceFeatures", `{ ...${featureValue}, priority: NaN }`),
  },
  {
    name: "non-function apply",
    requirement: "apply",
    body: entry("serviceFeatures", `{ ...${featureValue}, apply: true }`),
  },
  {
    name: "non-function validateEffective",
    requirement: "validateEffective",
    body: entry("serviceFeatures", `{ ...${featureValue}, validateEffective: false }`),
  },
  {
    name: "non-function declareEndpoints",
    requirement: "declareEndpoints",
    body: entry("serviceFeatures", `{ ...${featureValue}, declareEndpoints: false }`),
  },
  {
    name: "unknown capability",
    requirement: "requires",
    body: entry("serviceFeatures", `{ ...${featureValue}, requires: ["toString"] }`),
  },
  {
    name: "invalid schema",
    requirement: "schema",
    body: entry("serviceFeatures", `{ ...${featureValue}, schema: {} }`),
  },
])("attributes $name to the plugin when its service feature is requested", async ({ body, requirement }) => {
  const loaded = await withRegistry(
    (root) =>
      writeRegistry(join(root, "plugins"), [
        {
          name: pluginName,
          contributes: requirement === "manifest" ? {} : { serviceFeatures: [id] },
          body,
        },
      ]),
    loadFeature.pipe(Effect.result),
  );
  expect(loaded).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "PluginLoadError", pluginName, cause: { kind: "serviceFeatures", id, requirement } },
  });
});

test.each([
  {
    kind: "appFeatures",
    body: entry("appFeatures", `{ ...${featureValue}, selectors: { names: ["web"] } }`),
    load: PluginRegistry.use((registry) => registry.loadAppFeature(id)).pipe(Effect.asVoid, Effect.result),
  },
  {
    kind: "serviceTypes",
    body: entry(
      "serviceTypes",
      `{ id: "${id}", name: "${id}", base: "lando", schema: Schema.Unknown, resolve: () => Effect.void }`,
    ),
    load: PluginRegistry.use((registry) => registry.loadServiceType(id)).pipe(Effect.asVoid, Effect.result),
  },
])("attributes an undeclared $kind contribution to its exporter", async ({ kind, body, load }) => {
  const loaded = await withRegistry(
    (root) =>
      writeRegistry(join(root, "plugins"), [
        {
          name: pluginName,
          contributes: {},
          body,
        },
      ]),
    load,
  );
  expect(loaded).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "PluginLoadError",
      pluginName,
      cause: { kind, id, requirement: "manifest" },
    },
  });
});

test("attributes a malformed external parent to the plugin when resolving its child service type", async () => {
  const parent = "custom-parent";
  const child = "custom-child";
  const loaded = await withRegistry(
    (root) =>
      writeRegistry(join(root, "plugins"), [
        {
          name: pluginName,
          contributes: { serviceTypes: [parent, child] },
          body: `export const serviceTypes = new Map([
        ["${parent}", { id: "${parent}", name: "${parent}", base: "lando", schema: Schema.Unknown, resolve: true }],
        ["${child}", { id: "${child}", name: "${child}", base: "lando", schema: Schema.Unknown, extends: "${parent}", resolve: () => Effect.void }],
      ]);`,
        },
      ]),
    PluginRegistry.use((registry) => registry.loadServiceType(child)).pipe(Effect.result),
  );
  expect(loaded).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "PluginLoadError",
      pluginName,
      cause: { kind: "serviceTypes", id: parent, requirement: "resolve" },
    },
  });
});
