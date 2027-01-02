import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot, selectRecipeVariants } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { DEFAULT_PHP_VERSION, createProjectTool } from "../../src/recipes/builtin/source-php.ts";
import { bundledRecipe, recompiledBundledDigest, selectedFragment } from "../_support/bundled-recipe.ts";

const {
  decomposer: wordpressDecomposer,
  producer: wordpressProducer,
  snapshot: wordpressSnapshot,
  contentDigest: WORDPRESS_CONTENT_DIGEST,
  manifest,
} = bundledRecipe("wordpress");

const validInput: RecipeDecomposeInput = {
  producer: wordpressProducer,
  options: { php: DEFAULT_PHP_VERSION, redis: false },
  secrets: {},
};
const typedOptionFailureInput: RecipeDecomposeInput = { ...validInput, options: { php: 83, redis: false } };
const missingRecipeInput: RecipeDecomposeInput = {
  ...validInput,
  producer: { ...wordpressProducer, recipeId: "missing" },
};
const decomposer = wordpressDecomposer({ redactor: createStandaloneRedactor("secrets") });
const cases = [
  { php: DEFAULT_PHP_VERSION, redis: false, cron: false },
  { php: "8.1", redis: true, cron: false },
] as const;

describe("wordpress decomposition", () => {
  test("satisfies the provider-free shared contract when given valid and invalid inputs", async () => {
    // Given / When: only the redactor port is supplied by the contract harness.
    const result = await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "wordpress",
        factory: wordpressDecomposer,
        producer: wordpressProducer,
        validInput,
        typedOptionFailureInput,
        missingRecipeInput,
      }),
    );
    // Then
    expect(result).toBeUndefined();
  });

  test.each([...cases])("returns exact authoring data when options are %j", (options) => {
    // Given / When
    const result = Effect.runSync(decomposer.decompose({ ...validInput, options }));
    // Then
    const provenance = { id: "wordpress", version: "0.1.0", producer: wordpressProducer, options };
    expect<unknown>({ ...result, fragment: selectedFragment(result.fragment) }).toEqual({
      provenance,
      fragment: {
        lando: "^4",
        primary: "appserver",
        pages: { admin: "wp-admin/" },
        recipe: provenance,
        services: {
          appserver: {
            type: "php:{{ recipe.php }}",
            framework: "wordpress",
            allowOverride: true,
            uploadDirs: ["wp-content/uploads"],
            port: 80,
            depends_on: options.redis ? ["database", "cache"] : ["database"],
            ...(options.redis ? { extensions: ["redis"] } : {}),
            routes: [{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }],
            environment: { WP_HOME: "{{ service.url }}" },
          },
          database: { type: "mariadb" },
          ...(options.redis ? { cache: { type: "redis" } } : {}),
        },
        tooling: {
          wp: {
            service: "appserver",
            description: "Run WP-CLI inside the appserver service.",
            cmds: ["wp"],
            wrapper: true,
          },
          "wp-config": {
            service: "appserver",
            description: "Create wp-config.php with Lando's database settings and site URL.",
            env: {
              DB_NAME: "{{ services.database.creds.database }}",
              DB_USER: "{{ services.database.creds.user }}",
              DB_PASSWORD: "{{ services.database.creds.password }}",
              DB_HOST: "database:{{ services.database.port }}",
            },
            cmd: expect.stringContaining("wp config create"),
            wrapper: true,
          },
          "wp-install": {
            service: "appserver",
            description: "Install WordPress at the URL Lando publishes.",
            cmd: ["wp", "core", "install", "--url={{ services.appserver.url }}"],
            wrapper: true,
          },
          "wp-replace-url": {
            service: "appserver",
            description: "Replace an imported site URL with the one Lando publishes.",
            args: { from: { required: true, description: "URL the imported database uses." } },
            cmd: [
              "wp",
              "search-replace",
              "{{ args.from }}",
              "{{ services.appserver.url }}",
              "--all-tables",
              "--skip-columns=guid",
            ],
          },
          "create-project": createProjectTool,
        },
      },
    });
  });

  test("switches page-load cron through the appserver environment without replacing wp-config", () => {
    const wpConfig = (cron: boolean) =>
      Result.getOrThrow(
        selectRecipeVariants(
          Result.getOrThrow(
            renderRecipeSnapshot(wordpressSnapshot, { php: DEFAULT_PHP_VERSION, redis: false, cron }),
          ),
          { cron, redis: false },
        ),
      );
    const off = wpConfig(false);
    const on = wpConfig(true);
    expect(on.tooling).toEqual(off.tooling);
    expect(off.tooling).toMatchObject({
      "wp-config": {
        cmd: expect.stringContaining("define( 'DISABLE_WP_CRON', (bool) getenv( 'DISABLE_WP_CRON' ) );"),
      },
    });
    expect(on.services).toMatchObject({ appserver: { environment: { DISABLE_WP_CRON: "true" } } });
    expect(off.services).not.toHaveProperty("appserver.environment.DISABLE_WP_CRON");
  });

  test.each([
    { options: { php: 83, redis: false }, path: "options.php" },
    { options: { php: "8.0", redis: false }, path: "options.php" },
    { options: { php: "8.4", redis: "true" }, path: "options.redis" },
  ])("rejects a bad option when input is %j", ({ options, path }) => {
    // Given / When
    const error = Effect.runSync(Effect.flip(decomposer.decompose({ ...validInput, options })));
    // Then
    expect(error).toMatchObject({ _tag: "RecipeDecomposeError", reason: "option-type", path });
  });

  test("publishes the exact inventory when the manifest is decoded", () => {
    // Given / When
    // Then
    expect<unknown>(manifest.files).toEqual([]);
    expect(manifest.messages).toHaveLength(1);
    expect(manifest.snapshot?.assets).toEqual([]);
  });

  test("publishes a self-consistent migratable snapshot when the manifest is decoded", async () => {
    // Given / When
    // Then
    expect(await recompiledBundledDigest(manifest)).toBe(WORDPRESS_CONTENT_DIGEST);
    expect(manifest.snapshot).toEqual(wordpressSnapshot);
    expect(wordpressSnapshot.identity.contentDigest).toBe(WORDPRESS_CONTENT_DIGEST);
    expect(wordpressSnapshot.identity.recipeId).toBe(manifest.id);
    expect(wordpressSnapshot.identity.manifestVersion).toBe(manifest.version);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
    expect(wordpressSnapshot.optionTypes).toEqual({
      php: { kind: "enum", values: ["8.1", "8.2", "8.3", "8.4", "8.5", "8.6"] },
      redis: { kind: "boolean" },
      cron: { kind: "boolean" },
    });
    expect(wordpressSnapshot.defaults).toEqual({ php: DEFAULT_PHP_VERSION, redis: false, cron: false });
    expect(manifest.prompts?.find(({ name }) => name === "php")?.default).toBe(DEFAULT_PHP_VERSION);
  });

  test.each([...cases])("renders the same snapshot when options are %j", (options) => {
    // Given
    const { fragment } = Effect.runSync(decomposer.decompose({ ...validInput, options }));
    const {
      recipe: _recipe,
      name: _name,
      ...authoring
    } = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(fragment);
    // When
    const rendered = Result.getOrThrow(renderRecipeSnapshot(wordpressSnapshot, options));
    // Then
    expect<unknown>(rendered).toEqual(authoring);
  });
});
