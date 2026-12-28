import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { testTranslator } from "./fixtures/test-ports.ts";

const translate = (recipe: string, config: string) =>
  testTranslator.translate(
    documentSet([document(".lando.yml", `name: test-app\nrecipe: ${recipe}\n${config}`)]),
  );

test("uses the supplied options, pins the Drupal alias, and renames via", async () => {
  const result = await Effect.runPromise(
    translate("drupal11", "config: {via: nginx, php: 8.3, webroot: public, database: postgres:18}\n"),
  );
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options", {
    composer: "2",
    database: "postgres:18",
    drupal: "11",
    php: "8.3",
    webroot: "public",
    webserver: "nginx",
  });
});

test.each(["", "config: null\n", "config: []\n"])("keeps the Drupal pin with %j", async (config) => {
  const result = await Effect.runPromise(translate("drupal11", config));
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options.drupal", "11");
});

test("applies a configured Drupal version over the alias pin", async () => {
  const result = await Effect.runPromise(translate("drupal11", "config: {drupal: 12}\n"));
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options.drupal", "12");
});

test("retains typed false and reports the recipe keys Lando 3 ignored at their authored locations", async () => {
  const result = await Effect.runPromise(
    translate(
      "lamp",
      "config: {composer_version: false, composer: false, constructor: unused, __proto__: unused, drush: 12, via: nginx}\n",
    ),
  );
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options.composer", false);
  expect(result.diagnostics.filter(({ kind }) => kind === "dropped")).toEqual(
    ["composer", "constructor", "__proto__", "drush"].map((key) =>
      expect.objectContaining({ keyPath: ["config", key], sourceId: ".lando.yml", span: expect.any(Object) }),
    ),
  );
});

test("uses the numeric YAML value for a string version choice", async () => {
  const result = await Effect.runPromise(translate("wordpress", "config: {php: 8.10, redis: true}\n"));
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options", { php: "8.1", redis: true });
});

test.each([
  ["php", "null"],
  ["webroot", '""'],
  ["webroot", '"has spaces"'],
  ["webroot", "null"],
  ["webroot", "[]"],
  ["webroot", "{}"],
  ["webroot", "!load root.txt"],
])("refuses invalid lamp %s: %s at its legacy path", async (key, value) => {
  const result = await Effect.runPromise(
    translate("lamp", `config:\n  ${key}: ${value}\n`).pipe(Effect.result),
  );
  expect(Result.isFailure(result) && result.failure.cause).toMatchObject({
    _tag: "Lando3UnsupportedRecipeError",
    reason: "invalid-option",
    keyPath: ["config", key],
  });
});

test.each([
  ["7.4", "8.1"],
  ['"8.10"', "8.6"],
  ["latest", "8.5"],
] as const)("chooses an offered lamp PHP version for %s", async (requested, selected) => {
  const result = await Effect.runPromise(
    translate("lamp", `config: {php: ${requested}, database: 'mysql:8.0'}\n`),
  );
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options.php", selected);
  expect(
    result.diagnostics.filter(
      ({ kind, keyPath, compatibility }) =>
        kind === "needs-review" && !compatibility && keyPath.join(".") === "config.php",
    ),
  ).toHaveLength(1);
});

test("locates recipe patch narrowing separately from a database version change", async () => {
  const { diagnostics, outputs } = await Effect.runPromise(
    translate("lamp", "config: {php: '8.2.10', database: 'mysql:5.7'}\n"),
  );
  expect(outputs[0]?.fragment).toMatchObject({
    recipe: { options: { php: "8.2", database: "mysql:8.0" } },
  });
  expect(
    diagnostics.filter(({ kind, keyPath }) => kind === "needs-review" && keyPath.join(".") === "config.php"),
  ).toHaveLength(1);
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["config", "database"],
      remediation: expect.stringContaining("recipe.options.database"),
    }),
  );
});

test.each(['"true"', "1", "null", "[]", "{}", "!load flag.txt"])(
  "refuses non-boolean Redis %s",
  async (value) => {
    const result = await Effect.runPromise(
      translate("wordpress", `config:\n  redis: ${value}\n`).pipe(Effect.result),
    );
    expect(Result.isFailure(result) && result.failure.cause).toMatchObject({
      _tag: "Lando3UnsupportedRecipeError",
      reason: "invalid-option",
      keyPath: ["config", "redis"],
    });
  },
);

test.each([
  ["pantheon", "hoster"],
  ["platformsh", "hoster"],
  ["upsun", "hoster"],
  ["lagoon", "hoster"],
  ["acquia", "hoster"],
  ["drupal6", "no-v4-version"],
  ["drupal12", "unknown"],
  ["craft", "unknown"],
  ["nonsense", "unknown"],
  ["{name: lamp}", "non-string"],
  ["[lamp]", "non-string"],
  ["!load recipe.txt", "non-string"],
  ["null", "non-string"],
  ["3", "non-string"],
  ["true", "non-string"],
])("refuses legacy recipe %s as %s", async (recipe, reason) => {
  const result = await Effect.runPromise(translate(recipe, "").pipe(Effect.result));
  expect(Result.isFailure(result) && result.failure.cause).toMatchObject({
    _tag: "Lando3UnsupportedRecipeError",
    reason,
    keyPath: ["recipe"],
  });
});

test.each([
  ["", true],
  ['config: {php: "7.4"}\n', true],
  ["services: {appserver: {type: 'php:7.4'}}\n", true],
  ["services: {appserver: {type: php}}\n", true],
  ["config: {php: 8.1}\n", false],
  ["services: {appserver: {type: 'php:8.3'}}\n", false],
  ["services: {appserver: {type: 'php:8.1.27'}}\n", false],
  ['config: {php: "8.3.4"}\n', false],
  ["services: {appserver: {overrides: {image: 'php:7.4-apache'}}}\n", false],
])("converts drupal8 only on a PHP version it already ran: %j", async (settings, isRefused) => {
  const { diagnostics } = await Effect.runPromise(translate("drupal8", settings));
  expect(
    diagnostics.filter(({ kind, keyPath }) => kind === "unsupported" && keyPath[0] === "recipe"),
  ).toEqual(
    isRefused
      ? [expect.objectContaining({ kind: "unsupported", keyPath: ["recipe"], span: expect.any(Object) })]
      : [],
  );
});
