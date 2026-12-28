import { expect, test } from "bun:test";
import { Effect } from "effect";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { testTranslator } from "./fixtures/test-ports.ts";

const translate = (config: string) =>
  Effect.runPromise(
    testTranslator.translate(documentSet([document(".lando.yml", `name: example\n${config}`)])),
  );

test.each([
  ["1", "2", "needs-review"],
  ["2-latest", "2", "rewritten"],
  ["2.0.7", "2", "needs-review"],
  ["2.2", "2", "needs-review"],
  ["2.7.7", "2", "needs-review"],
])("translates recipe Composer %s to %s with %s", async (requested, selected, kind) => {
  const result = await translate(`recipe: lamp\nconfig: {php: '8.5', composer_version: ${requested}}\n`);
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options.composer", selected);
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind,
      sourceId: ".lando.yml",
      keyPath: ["config", "composer_version"],
      span: expect.any(Object),
    }),
  );
});

test("translates recipe Composer 2.7.7 to 2.7.7 with rewritten when PHP is 8.4", async () => {
  const result = await translate(`recipe: lamp\nconfig: {php: '8.4', composer_version: 2.7.7}\n`);
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options.composer", "2.7.7");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "rewritten",
      sourceId: ".lando.yml",
      keyPath: ["config", "composer_version"],
      span: expect.any(Object),
    }),
  );
});

test.each([
  ["recipe: wordpress\nconfig: {composer_version: 1-latest}\n", ["config", "composer_version"], undefined],
  [
    "services: {appserver: {type: 'php:8.4', composer_version: 1.10.x}}\n",
    ["services", "appserver", "composer_version"],
    { version: "2" },
  ],
] as const)("upgrades Composer 1 with one located review in %s", async (config, keyPath, composer) => {
  const result = await translate(config);
  expect(result.outputs).toHaveLength(1);
  if (composer === undefined)
    expect(result.outputs[0]?.fragment).not.toHaveProperty("services.appserver.composer");
  else expect(result.outputs[0]?.fragment).toHaveProperty("services.appserver.composer", composer);
  expect(result.diagnostics.filter((diagnostic) => diagnostic.keyPath.at(-1) === "composer_version")).toEqual(
    [
      expect.objectContaining({
        kind: "needs-review",
        sourceId: ".lando.yml",
        keyPath,
        span: expect.any(Object),
      }),
    ],
  );
});

test("keeps the recipe's implicit Composer default after narrowing an unavailable pin", async () => {
  const result = await translate("recipe: wordpress\nconfig: {composer_version: 2.0.7}\n");
  expect(result.outputs[0]?.fragment).not.toHaveProperty("services.appserver.composer");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["config", "composer_version"],
    }),
  );
});

test("disables Composer through a recipe option that accepts false", async () => {
  const result = await translate("recipe: lamp\nconfig: {composer_version: false}\n");
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options.composer", false);
  expect(result.outputs[0]?.fragment).not.toHaveProperty("services.appserver.composer");
});

test.each([
  ["8.4", "2.7.7", "rewritten"],
  ["8.5", "2", "needs-review"],
])("translates Composer 2.7.7 for explicit PHP %s as %s", async (php, version, kind) => {
  const result = await translate(`services: {appserver: {type: 'php:${php}', composer_version: 2.7.7}}\n`);
  expect(result.outputs[0]?.fragment).toHaveProperty("services.appserver.composer.version", version);
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind,
      keyPath: ["services", "appserver", "composer_version"],
    }),
  );
});

test("uses the authored appserver Composer version instead of a shadowed recipe setting", async () => {
  const result = await translate(
    "recipe: lamp\nconfig: {composer_version: 1}\nservices: {appserver: {type: 'php:8.4', composer_version: 2.7.7}}\n",
  );
  expect(result.outputs[0]?.fragment).toHaveProperty("services.appserver.composer.version", "2.7.7");
  expect(result.diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
});

test("checks a recipe Composer pin against the PHP version authored on appserver", async () => {
  const result = await translate(
    "recipe: lamp\nconfig: {php: '8.4', composer_version: 2.7.7}\nservices: {appserver: {type: 'php:8.5'}}\n",
  );
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options.composer", "2");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["config", "composer_version"],
    }),
  );
});

test.each([
  ["recipe: lamp\nconfig:\n  composer_version:\n", "recipe.options.composer", "2"],
  [
    "services:\n  appserver:\n    type: 'php:8.4'\n    composer_version:\n",
    "services.appserver.composer",
    undefined,
  ],
])("uses default Composer for an empty YAML value in %s", async (config, path, expected) => {
  const result = await translate(config);
  if (expected === undefined) expect(result.outputs[0]?.fragment).not.toHaveProperty(path);
  else expect(result.outputs[0]?.fragment).toHaveProperty(path, expected);
  expect(result.diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
});

test.each([
  ["recipe: lamp\nconfig: {php: '8.4', composer_version: 2.7.7}\n", "recipe.options.composer"],
  [
    "services: {appserver: {type: 'php:8.4', composer_version: 2.7.7}}\n",
    "services.appserver.composer.version",
  ],
])("names the destination when a Composer pin stays the same in %s", async (config, destination) => {
  const result = await translate(config);
  const message = result.diagnostics.find(
    ({ kind, keyPath }) => kind === "rewritten" && keyPath.at(-1) === "composer_version",
  )?.message;
  expect(message).toContain(destination);
  expect(message?.match(/2\.7\.7/g)).toHaveLength(1);
});
