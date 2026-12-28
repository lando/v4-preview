import { expect, test } from "bun:test";
import { isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { LandofileAuthoringFragment, LandofileAuthoringFragmentNative } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import { mapping } from "../src/recipe-layer-choices.ts";
import { document, documentSet, fakeDecomposers } from "./fixtures/fake-decomposers.ts";
import { LANDO3_PHP_APACHE } from "./fixtures/lando3-defaults.ts";
import { makeTestTranslator as makeLando3ConfigTranslator } from "./fixtures/test-ports.ts";

/**
 * An authoring fragment is a recursive partial whose value sites may also hold
 * expression strings, so narrow one before merging it. A translator output that
 * is not a mapping is a bug, and failing loudly beats widening the type.
 */
const asRecord = (value: unknown): Record<string, unknown> => {
  const native = Schema.encodeSync(LandofileAuthoringFragmentNative)(
    Schema.decodeUnknownSync(LandofileAuthoringFragment)(value, { onExcessProperty: "error" }),
    { onExcessProperty: "error" },
  );
  if (typeof native !== "object" || native === null || Array.isArray(native)) {
    throw new Error(`Expected an authoring mapping, received ${JSON.stringify(value)}.`);
  }
  return Object.fromEntries(Object.entries(native));
};

const setup = (nested = false) => {
  const fake = fakeDecomposers(nested);
  return {
    fake,
    translator: makeLando3ConfigTranslator({
      decomposers: fake.decomposers,
      redactor: createRedactor("secrets"),
    }),
  };
};

test.each([
  ["laravel", "artisan", "php /app/site/artisan", [":php-local", "artisan"]],
  ["symfony", "console", "php /app/site/bin/console", [":php-local", "bin/console"]],
] as const)("keeps the %s command beside the webroot's parent", async (recipe, task, command, normal) => {
  const fake = fakeDecomposers(false, false, undefined, [recipe]);
  const snapshot = fake.recipeOptions.get("lamp");
  if (snapshot === undefined) throw new Error("Expected PHP recipe options");
  const translator = makeLando3ConfigTranslator({
    decomposers: fake.decomposers,
    recipeOptions: new Map([[recipe, snapshot]]),
  });
  const check = async (config: string, override = "") => {
    const result = await Effect.runPromise(
      translator.translate(
        documentSet([
          document(".lando.dist.yml", `config: {webroot: ${config}}\n`),
          document(".lando.yml", `recipe: ${recipe}\n${override}`),
        ]),
      ),
    );
    return mergeLandofiles(result.outputs.map(({ fragment }) => asRecord(fragment)));
  };
  expect(await check("site/public")).toHaveProperty(`tooling.${task}.cmd`, command);
  expect(await check("public")).toHaveProperty(`tooling.${task}.cmd`, normal);
  expect(await check("site/public", `tooling: {${task}: {cmd: 'echo custom'}}`)).toHaveProperty(
    `tooling.${task}.cmd`,
    "echo custom",
  );
});

/** The recipe over the database Lando 3 ran, which the fake recipe doesn't define. */
const wordpressApp = (
  recipe: { readonly provenance: unknown; readonly fragment: unknown } | undefined,
): Record<string, unknown> => {
  const fragment = asRecord(recipe?.fragment);
  return {
    recipe: recipe?.provenance,
    ...fragment,
    tooling: { php: { cmd: "php", service: "appserver", wrapper: true } },
    services: {
      ...mapping(fragment.services),
      appserver: mergeLandofiles([LANDO3_PHP_APACHE, mapping(mapping(fragment.services).appserver)]),
      database: {
        type: "mysql:8.0",
        ports: ["3306"],
        creds: { user: "wordpress", password: "wordpress", database: "wordpress" },
      },
    },
  };
};
const versionsNote = expect.objectContaining({
  message: expect.stringContaining("PHP 7.4 to 8.1 and MySQL 5.7 to 8.0"),
});
const infoNote = expect.objectContaining({ message: expect.stringContaining("LANDO_INFO") });
const loginNote = expect.objectContaining({
  message: expect.stringContaining("Kept the login Lando 3 gave database"),
});
const redisDocuments = () => [
  document(".lando.dist.yml", "recipe: wordpress\nconfig: {redis: true}\n"),
  document(".lando.local.yml", "config: {redis: false}\n"),
];

test("removes redis across layers while preserving appserver and final equivalence", async () => {
  const { fake, translator } = setup();
  const result = await Effect.runPromise(translator.translate(documentSet(redisDocuments())));
  expect(result.outputs.find(({ targetLayer }) => targetLayer === "dist")?.fragment).toMatchObject({
    services: { appserver: { type: "php:8.3" } },
  });
  expect(result.outputs.find(({ targetLayer }) => targetLayer === "dist")?.fragment).toHaveProperty(
    "services.redis.image",
    "redis:7",
  );
  expect(result.outputs.find(({ targetLayer }) => targetLayer === "local")?.fragment).toHaveProperty(
    "services.redis._tag",
    "LandofileReset",
  );
  const relocations = result.diagnostics.filter(({ kind }) => kind === "needs-review");
  expect(relocations).toEqual([versionsNote, infoNote, loginNote]);
  expect(fake.calls).toHaveLength(2);
  expect(fake.calls.map(({ secrets }) => secrets)).toEqual([{}, {}]);
  const final = fake.results.at(-1);
  expect(mergeLandofiles(result.outputs.map(({ fragment }) => asRecord(fragment)))).toEqual({
    ...wordpressApp(final),
  });
});

test("keeps the recipe's variants and writes only the changed option in a later file", async () => {
  const { fake, translator } = setup(true);
  const result = await Effect.runPromise(translator.translate(documentSet(redisDocuments())));
  const layer = (target: string) =>
    result.outputs.find(({ targetLayer }) => targetLayer === target)?.fragment;
  expect(layer("dist")).toEqual({
    ...wordpressApp(fake.results[0]),
  });
  expect(layer("local")).toEqual({ recipe: { options: { redis: false } } });
  expect(result.diagnostics.filter(({ kind }) => kind === "needs-review")).toEqual([
    versionsNote,
    infoNote,
    loginNote,
  ]);
});

test("folds the legacy recipe interval into dist", async () => {
  const { fake, translator } = setup();
  const result = await Effect.runPromise(
    translator.translate(
      documentSet([
        document(".lando.dist.yml", "config: {redis: true}\n"),
        document(".lando.recipe.yml", "recipe: wordpress\n"),
      ]),
    ),
  );
  expect(result.outputs.map(({ targetLayer }) => targetLayer)).toEqual(["dist"]);
  expect(result.outputs[0]?.fragment).toEqual({
    ...wordpressApp(fake.results[0]),
  });
  expect(fake.calls[0]?.options.redis).toBe(true);
});

test("deduplicates dropped config and orders diagnostics by source layer", async () => {
  const { translator } = setup();
  const result = await Effect.runPromise(
    translator.translate(
      documentSet([
        document(".lando.local.yml", "config: {redis: true}\nservices: {}\n"),
        document(".lando.dist.yml", "recipe: wordpress\nconfig: {drush: 12}\n"),
      ]),
    ),
  );
  const dropped = result.diagnostics.filter(({ kind }) => kind === "dropped");
  expect(dropped).toHaveLength(1);
  expect(dropped[0]).toMatchObject({
    keyPath: ["config", "drush"],
    span: { start: { line: 2 } },
    remediation: expect.any(String),
  });
  expect(result.diagnostics.map(({ kind }) => kind)).toEqual([
    "generated",
    "needs-review",
    "needs-review",
    "needs-review",
    "dropped",
  ]);
  expect(
    result.diagnostics.filter(({ kind }) => kind === "unsupported").map(({ keyPath }) => keyPath),
  ).toEqual([]);
});

test.each(["pantheon", "unknown-id", "drupal6"])(
  "rejects unsupported recipe %s without outputs",
  async (recipe) => {
    const { translator } = setup();
    const result = await Effect.runPromise(
      Effect.result(translator.translate(documentSet([document(".lando.dist.yml", `recipe: ${recipe}\n`)]))),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure).not.toHaveProperty("outputs");
  },
);

test("emits deterministic outputs and diagnostics", async () => {
  const { translator } = setup();
  const input = documentSet(redisDocuments());
  const first = await Effect.runPromise(translator.translate(input));
  const second = await Effect.runPromise(translator.translate(input));
  expect(second.outputs).toEqual(first.outputs);
  expect(second.diagnostics).toEqual(first.diagnostics);
});

test("a later option change preserves complete provenance in the merged recipe", async () => {
  const { translator } = setup();
  const result = await Effect.runPromise(translator.translate(documentSet(redisDocuments())));
  const local = result.outputs.find(({ targetLayer }) => targetLayer === "local");
  expect(local?.fragment).toHaveProperty("recipe", { options: { redis: false } });
  expect(mergeLandofiles(result.outputs.map(({ fragment }) => asRecord(fragment))).recipe).toMatchObject({
    id: "wordpress",
    version: "1.0.0",
    producer: { recipeId: "wordpress", sourceKind: "bundled" },
    options: { php: "8.1", redis: false },
  });
});

test("rejects a tagged config file instead of lowering defaults", async () => {
  const { translator } = setup();
  const result = await Effect.runPromise(
    Effect.result(
      translator.translate(
        documentSet([document(".lando.yml", "recipe: wordpress\nconfig: !load config.yml\n")]),
      ),
    ),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") {
    expect(result.failure.message).toBe("config is a tagged file reference and was not read.");
    expect(result.failure.remediation).toContain("Inline config");
  }
});

test("rejects a non-boolean recipe option instead of describing it as a string", async () => {
  const { translator } = setup();
  const result = await Effect.runPromise(
    Effect.result(
      translator.translate(
        documentSet([document(".lando.yml", 'recipe: wordpress\nconfig: {redis: "yes"}\n')]),
      ),
    ),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") {
    expect(result.failure.message).toBe(
      "config.redis must be true or false for the Lando 4 wordpress recipe option redis.",
    );
  }
});

test("single-layer conversion keeps an already lowered recipe and applies a later option", async () => {
  const { fake, translator } = setup();
  const first = await Effect.runPromise(
    translator.translate(documentSet([document(".lando.dist.yml", "name: app\nrecipe: wordpress\n")])),
  );
  const dist = first.outputs.find(({ targetLayer }) => targetLayer === "dist");
  if (dist === undefined) throw new Error("expected dist output");
  const input = documentSet([
    document(
      ".lando.dist.yml",
      'name: app\nrecipe:\n  id: wordpress\n  version: "1.0.0"\n  options:\n    php: "8.3"\n    redis: false\nservices:\n  appserver:\n    image: php:8.3\n',
    ),
    document(".lando.local.yml", "config: {redis: true}\n"),
  ]);
  const result = await Effect.runPromise(
    translator.translate({
      ...input,
      mode: "single-layer",
      selectedSourceIds: [document(".lando.local.yml", "").sourceId],
      writableLayerIds: ["local"],
      currentLowerV4Fragments: [{ layerId: "dist", fragment: dist.fragment }],
    }),
  );
  expect(result.outputs.map(({ targetLayer }) => targetLayer)).toEqual(["local"]);
  const final = fake.results.at(-1);
  expect(
    mergeLandofiles([asRecord(dist.fragment), ...result.outputs.map(({ fragment }) => asRecord(fragment))]),
  ).toEqual({
    name: "app",
    ...wordpressApp(final),
  });
});

test("single-layer conversion resets a service without rewriting its established layer", async () => {
  const { translator } = setup();
  const first = await Effect.runPromise(
    translator.translate(
      documentSet([document(".lando.dist.yml", "recipe: wordpress\nconfig: {redis: true}\n")]),
    ),
  );
  const dist = first.outputs.find(({ targetLayer }) => targetLayer === "dist");
  if (dist === undefined) throw new Error("expected dist output");
  const input = documentSet([
    document(".lando.dist.yml", "recipe:\n  id: wordpress\n"),
    document(".lando.local.yml", "config: {redis: false}\n"),
  ]);
  const result = await Effect.runPromise(
    Effect.result(
      translator.translate({
        ...input,
        mode: "single-layer",
        selectedSourceIds: [document(".lando.local.yml", "").sourceId],
        writableLayerIds: ["local"],
        currentLowerV4Fragments: [{ layerId: "dist", fragment: dist.fragment }],
      }),
    ),
  );
  expect(result._tag).toBe("Success");
  if (result._tag !== "Success") throw result.failure;
  expect(result.success.outputs.map(({ targetLayer }) => targetLayer)).toEqual(["local"]);
  expect(result.success.outputs[0]?.fragment).toHaveProperty("services.redis._tag", "LandofileReset");
});

test("reports config that has no recipe", async () => {
  const { translator } = setup();
  const result = await Effect.runPromise(
    translator.translate(documentSet([document(".lando.yml", "config: {php: 8.3}\n")])),
  );
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "unsupported",
      keyPath: ["config"],
      message: "config has no Lando 3 recipe to apply to.",
    }),
  );
});

/** Stands for the converted file whose fragment the request holds. */
const LANDO4 = "recipe:\n  id: wordpress\n";

test.each([
  ["config: {php: '8.5'}\n", ["config", "php"]],
  ["services: {appserver: {type: 'php:8.5'}}\n", ["services", "appserver", "type"]],
] as const)("single-layer conversion replaces an incompatible Composer pin for %s", async (yaml, keyPath) => {
  const fake = fakeDecomposers(false, false, { type: "php:{{ recipe.php }}" });
  const translator = makeLando3ConfigTranslator({ decomposers: fake.decomposers });
  const { outputs } = await Effect.runPromise(
    translator.translate(
      documentSet([
        document(
          ".lando.yml",
          "name: app\nrecipe: lamp\nconfig: {php: '8.3'}\nservices: {appserver: {composer_version: '2.7.7', composer: {vendor/tool: '^1'}}}\n",
        ),
      ]),
    ),
  );
  const base = outputs[0]?.fragment;
  expect(base).toHaveProperty("services.appserver.composer.version", "2.7.7");
  if (base === undefined) throw new Error("expected canonical output");
  const local = document(".lando.local.yml", yaml);
  const result = await Effect.runPromise(
    translator.translate({
      ...documentSet([document(".lando.yml", "recipe:\n  id: lamp\n"), local]),
      mode: "single-layer",
      selectedSourceIds: [local.sourceId],
      writableLayerIds: ["local"],
      currentLowerV4Fragments: [{ layerId: "canonical", fragment: base }],
    }),
  );
  expect(result.outputs.map(({ targetLayer }) => targetLayer)).toEqual(["local"]);
  expect(result.outputs[0]?.fragment).toHaveProperty("services.appserver.composer.version", "2");
  expect(
    mergeLandofiles([asRecord(base), ...result.outputs.map(({ fragment }) => asRecord(fragment))]),
  ).toHaveProperty("services.appserver.composer", { version: "2", packages: { "vendor/tool": "^1" } });
  const notes = result.diagnostics.filter(
    ({ kind, message }) => kind === "needs-review" && message.includes("Composer"),
  );
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({ sourceId: local.sourceId, keyPath });
  expect(notes[0]?.message).toContain("2.7.7");
  expect(notes[0]?.message).toContain("8.5");
});

test("single-layer conversion merges established deltas before applying a later option", async () => {
  const { fake, translator } = setup();
  const full = await Effect.runPromise(
    translator.translate(
      documentSet([
        document(".lando.dist.yml", "recipe: wordpress\nconfig: {redis: false}\n"),
        document(".lando.yml", "config: {redis: true}\n"),
      ]),
    ),
  );
  const dist = full.outputs.find(({ targetLayer }) => targetLayer === "dist");
  const canonical = full.outputs.find(({ targetLayer }) => targetLayer === "canonical");
  if (dist === undefined || canonical === undefined) throw new Error("expected dist and canonical outputs");
  const local = document(".lando.local.yml", 'config: {php: "8.2"}\n');
  const input = documentSet([document(".lando.dist.yml", LANDO4), document(".lando.yml", LANDO4), local]);
  const result = await Effect.runPromise(
    translator.translate({
      ...input,
      mode: "single-layer",
      selectedSourceIds: [local.sourceId],
      writableLayerIds: ["local"],
      currentLowerV4Fragments: [
        { layerId: "dist", fragment: dist.fragment },
        { layerId: "canonical", fragment: canonical.fragment },
      ],
    }),
  );
  expect(result.outputs.map(({ targetLayer }) => targetLayer)).toEqual(["local"]);
  expect(fake.calls.at(-1)?.options).toMatchObject({ php: "8.2", redis: true });
  const final = fake.results.at(-1);
  expect(
    mergeLandofiles([
      asRecord(dist.fragment),
      asRecord(canonical.fragment),
      ...result.outputs.map(({ fragment }) => asRecord(fragment)),
    ]),
  ).toEqual({
    ...wordpressApp(final),
  });
});

test.each([false, true])(
  "keeps an edited generated scalar and names it for review regardless of producer digest: stale=%s",
  async (stale) => {
    const { translator } = setup();
    const base = document(".lando.yml", "name: app\nrecipe: drupal\n");
    const first = await Effect.runPromise(translator.translate(documentSet([base])));
    const fragment = asRecord(first.outputs[0]?.fragment);
    const recipe = fragment.recipe;
    if (!isPlainRecord(recipe) || !isPlainRecord(recipe.producer))
      throw new Error("Expected recipe provenance.");
    const established = {
      ...fragment,
      recipe: {
        ...recipe,
        producer: stale ? { ...recipe.producer, contentDigest: `sha256:${"0".repeat(64)}` } : recipe.producer,
      },
      services: { database: { image: "mysql:8.4" } },
    };
    const local = document(".lando.local.yml", 'config: {database: "postgres:16"}\n');
    const result = await Effect.runPromise(
      translator.translate({
        ...documentSet([document(".lando.yml", LANDO4), local]),
        mode: "single-layer",
        selectedSourceIds: [local.sourceId],
        writableLayerIds: ["local"],
        currentLowerV4Fragments: [
          {
            layerId: "canonical",
            fragment: Schema.encodeSync(LandofileAuthoringFragment)(
              Schema.decodeUnknownSync(LandofileAuthoringFragmentNative)(established),
            ),
          },
        ],
      }),
    );
    const merged = mergeLandofiles([
      established,
      ...result.outputs.map(({ fragment }) => asRecord(fragment)),
    ]);
    expect(merged).toHaveProperty("recipe.options.database", "postgres:16");
    expect(merged).toHaveProperty("services.database.image", "mysql:8.4");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: "needs-review",
        sourceId: local.sourceId,
        keyPath: ["config", "database"],
        message: expect.stringContaining("services.database.image"),
      }),
    );
  },
);
