import { describe, expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { fullRecipeMigratability, renderRecipeSnapshot, selectRecipeVariants } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { DEFAULT_PHP_VERSION } from "../../src/recipes/builtin/source-php.ts";
import { bundledRecipe, recompiledBundledDigest } from "../_support/bundled-recipe.ts";

const {
  decomposer: factory,
  defaults,
  producer,
  snapshot,
  contentDigest,
  manifest,
} = bundledRecipe("bedrock");
const validInput: RecipeDecomposeInput = {
  producer,
  options: { php: DEFAULT_PHP_VERSION, redis: false, cron: false },
  secrets: {},
};

const render = (options: RecipeDecomposeInput["options"] = {}) =>
  Result.getOrThrow(
    selectRecipeVariants(
      Result.getOrThrow(renderRecipeSnapshot(snapshot, { ...validInput.options, ...options })),
      { ...validInput.options, ...options },
    ),
  );

describe("bedrock decomposition", () => {
  test("satisfies the provider-free shared contract when given valid and invalid inputs", async () => {
    await Effect.runPromise(
      runRecipeDecomposerContractSuite({
        name: "bedrock",
        factory,
        producer,
        validInput,
        typedOptionFailureInput: { ...validInput, options: { ...validInput.options, php: 83 } },
        missingRecipeInput: { ...validInput, producer: { ...producer, recipeId: "missing" } },
      }),
    );
  });

  test("serves web/ and keeps every setting except the password in the .env block", () => {
    expect(render()).toMatchObject({
      primary: "appserver",
      pages: { admin: "wp/wp-admin/" },
      services: {
        appserver: {
          type: "php:{{ recipe.php }}",
          framework: "wordpress",
          webroot: "web",
          uploadDirs: ["app/uploads"],
          allowOverride: true,
          depends_on: ["database"],
          routes: [{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }],
          dotenv: {
            seed: ".env.example",
            values: {
              WP_ENV: "development",
              DB_NAME: "{{ services.database.creds.database }}",
              DB_USER: "{{ services.database.creds.user }}",
              DB_HOST: "database:{{ services.database.port }}",
              DATABASE_URL: "",
            },
          },
          environment: {
            DB_PASSWORD: "{{ services.database.creds.password }}",
            WP_HOME: "{{ service.url }}",
            WP_SITEURL: "{{ service.url }}/wp",
          },
        },
        database: { type: "mariadb" },
      },
    });
  });

  test("leaves out wp-config because Bedrock commits its own", () => {
    const { tooling } = render() as { readonly tooling: Readonly<Record<string, unknown>> };
    expect(Object.keys(tooling).sort()).toEqual(["create-project", "wp", "wp-install", "wp-replace-url"]);
  });

  test("turns off page-load cron through .env when scheduled cron runs", () => {
    const values = (cron: boolean) =>
      (
        render({ cron }) as {
          readonly services: { readonly appserver: { readonly dotenv: { readonly values: object } } };
        }
      ).services.appserver.dotenv.values;
    expect(values(true)).toMatchObject({ DISABLE_WP_CRON: true, DATABASE_URL: "" });
    expect(values(false)).not.toHaveProperty("DISABLE_WP_CRON");
  });

  test.each(["8.1", "8.2"])("rejects PHP %s because Bedrock requires 8.3 or newer", (php) => {
    const decomposer = factory({ redactor: createStandaloneRedactor("secrets") });
    const error = Effect.runSync(
      Effect.flip(decomposer.decompose({ ...validInput, options: { ...validInput.options, php } })),
    );
    expect(error).toMatchObject({ _tag: "RecipeDecomposeError", reason: "option-type", path: "options.php" });
  });

  test("publishes a self-consistent migratable snapshot", async () => {
    expect(await recompiledBundledDigest(manifest)).toBe(contentDigest);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
    expect(defaults).toEqual({ php: DEFAULT_PHP_VERSION, redis: false, cron: false });
  });
});
