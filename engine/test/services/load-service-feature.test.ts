import { expect, test } from "bun:test";
import { join } from "node:path";
import { definePlugin } from "@lando/sdk/plugins";
import { PluginManifest } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { resolveLandofileForPlanning } from "../../src/planner/event-set";
import { loadServiceFeatures } from "../../src/planner/service-feature-input";
import * as PluginRegistryLayer from "../../src/plugins/registry";
import { compileTestLandofile } from "../compiled-landofile";
import { manifestFor, withRegistry, writeRegistry } from "./feature-registry-fixture";

const id = "app-b.env";
const requestedBy = "app-b";
const pluginName = "@example/app-b";
const featureValue = `{ id: "${id}", priority: 10, apply: () => Effect.void }`;
type Kind = "serviceFeatures" | "appFeatures" | "serviceTypes";

const entry = (kind: Kind, value: string) =>
  `export const ${kind} = new Map([[${JSON.stringify(id)}, ${value}]]);`;

const loadFeature = PluginRegistry.use((registry) => registry.loadServiceFeature(id, requestedBy));

test.each([
  { kind: "appFeatures", malformed: "{ selectors: { types: 42 } }", first: "broken", last: "selected" },
  { kind: "serviceFeatures", malformed: "{ priority: NaN }", first: "selected", last: "broken" },
] as const)(
  "attributes invalid $kind endpoints to the selected plugin",
  async ({ kind, malformed, first, last }) => {
    const valid =
      kind === "appFeatures"
        ? '{ selectors: { names: ["web"] }, declareEndpoints: () => Effect.succeed({ web: ["broken"] }) }'
        : '{ declareEndpoints: () => Effect.succeed(["broken"]) }';
    const manifest = Schema.decodeUnknownSync(PluginManifest)(
      manifestFor("test-service-type", { serviceTypes: [requestedBy] }),
    );
    const result = await withRegistry(
      (root) =>
        writeRegistry(
          join(root, "plugins"),
          [first, last].map((name) => ({
            name,
            contributes: { [kind]: [id] },
            body: entry(kind, `{ ...${featureValue}, ...${name === "broken" ? malformed : valid} }`),
          })),
        ),
      Effect.gen(function* () {
        return yield* resolveLandofileForPlanning({
          landofile: yield* compileTestLandofile(
            { name: "owner-test", services: { web: { type: requestedBy } } },
            "/srv/owner-test",
          ),
          pluginRegistry: yield* PluginRegistry,
          configService: undefined,
          fileSystem: undefined,
          pathsService: undefined,
          placement: () => Effect.succeed(undefined),
        });
      }),
      [
        definePlugin({
          name: manifest.name,
          manifest,
          serviceTypes: new Map([
            [
              requestedBy,
              {
                id: requestedBy,
                name: requestedBy,
                base: "l337",
                schema: Schema.Unknown,
                resolve: ({ service }) =>
                  Effect.succeed({
                    base: "l337",
                    normalizedConfig: service,
                    features: kind === "serviceFeatures" ? [{ id }] : [],
                  }),
              },
            ],
          ]),
        }),
      ],
    );
    expect(result._tag).toBe("Invalid");
    if (result._tag !== "Invalid") return;
    expect(result.issues).toMatchObject([
      {
        path: ["pluginEndpoints", "web", 0],
        message: expect.stringContaining(`Plugin selected feature ${id}`),
      },
    ]);
  },
);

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
  expect(feature).toMatchObject({ pluginId: pluginName, definition: { id, priority: 10 } });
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
  expect(loaded.pluginId).toBe(manifest.name);
  expect(loaded.definition).toBe(feature);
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
  expect(feature.definition.priority).toBe(30);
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
