import { describe, expect, test } from "bun:test";
import { fullRecipeMigratability, renderRecipeSnapshot } from "@lando/sdk/recipes";
import type { RecipeDecomposeInput } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { createProjectTool } from "../../src/recipes/builtin/source-php.ts";
import { bundledRecipe, recompiledBundledDigest } from "../_support/bundled-recipe.ts";

const {
  decomposer: lempDecomposer,
  producer: lempProducer,
  snapshot: lempSnapshot,
  manifest,
} = bundledRecipe("lemp");

const validInput: RecipeDecomposeInput = {
  producer: lempProducer,
  options: { php: "8.4" },
  secrets: {},
};
const typedOptionFailureInput: RecipeDecomposeInput = { ...validInput, options: { php: 83 } };
const missingRecipeInput: RecipeDecomposeInput = {
  ...validInput,
  producer: { ...lempProducer, recipeId: "missing" },
};
const decomposer = lempDecomposer({
  redactor: { redactString: (text) => text, redactPrefix: (text) => text, redactValue: (value) => value },
});
const authoring = {
  runtime: 4,
  primary: "appserver",
  services: {
    web: {
      type: "nginx",
      backend: "appserver",
      webroot: ".",
      routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
    },
    appserver: {
      type: "php:{{ recipe.php }}",
      framework: "none",
      via: "fpm",
      webroot: ".",
      depends_on: ["database"],
    },
    database: { type: "mariadb" },
  },
  tooling: {
    composer: {
      service: "appserver",
      description: "Run Composer inside the appserver service.",
      cmds: ["composer"],
      wrapper: true,
    },
    "create-project": createProjectTool,
    php: {
      service: "appserver",
      description: "Run the PHP CLI inside the appserver service.",
      cmds: ["php"],
      wrapper: true,
    },
  },
} as const;

describe("lemp decomposition", () => {
  test.each(["8.3", "8.2"])("wires nginx to PHP-FPM without an HTTP route on PHP %s", (php) => {
    // Given a supported PHP version.
    const input = { ...validInput, options: { php } };
    // When the LEMP services are decomposed.
    const { fragment } = Effect.runSync(decomposer.decompose(input));
    if (typeof fragment === "string") throw new TypeError("Expected an object fragment");
    if (
      typeof fragment.services === "string" ||
      (fragment.services !== undefined && "_tag" in fragment.services)
    )
      throw new TypeError("Expected object services");
    // Then nginx serves the shared webroot through the primary PHP-FPM service.
    expect(fragment.primary).toBe("appserver");
    expect(fragment.services?.web).toMatchObject({
      type: "nginx",
      backend: "appserver",
      webroot: ".",
      routes: [{ hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" }],
    });
    expect(fragment.services?.web).not.toHaveProperty("uploadDirs");
    expect(fragment.services?.appserver).toMatchObject({ via: "fpm", webroot: "." });
    expect(fragment.services?.appserver).not.toHaveProperty("routes");
  });

  test("satisfies the shared contract without provider, planner, or filesystem ports", async () => {
    // Given only the redactor port supplied by the contract harness.
    const harness = {
      name: "lemp",
      factory: lempDecomposer,
      producer: lempProducer,
      validInput,
      typedOptionFailureInput,
      missingRecipeInput,
    };
    // When the provider-free contract runs, then all assertions succeed.
    await Effect.runPromise(runRecipeDecomposerContractSuite(harness));
  });

  test.each(["8.4", "8.1", "8.6"])("preserves the exact authoring fragment when php is %s", (php) => {
    // Given merged default or non-default options.
    const options = { php };
    // When decomposition runs without an Effect context.
    const result = Effect.runSync(decomposer.decompose({ ...validInput, options }));
    // Then the options are provenance, not eagerly interpolated service values.
    const provenance = { id: "lemp", version: "0.1.0", producer: lempProducer, options };
    expect<unknown>(result).toEqual({ fragment: { ...authoring, recipe: provenance }, provenance });
    if (typeof result.fragment === "string") throw new TypeError("Expected an object fragment");
    expect(Object.keys(result.fragment.services ?? {})).toEqual(["web", "appserver", "database"]);
  });

  test.each([{ php: "8.0" }, { php: 83 }, { php: false }, { php: ["8.3"] }])(
    "rejects invalid php option %j",
    ({ php }) => {
      // Given a value outside the persistable PHP enum.
      const input = { ...validInput, options: { php } };
      // When decomposition fails.
      const error = Effect.runSync(Effect.flip(decomposer.decompose(input)));
      // Then it identifies the option boundary.
      expect(error).toMatchObject({
        _tag: "RecipeDecomposeError",
        reason: "option-type",
        path: "options.php",
      });
    },
  );

  test("publishes exactly the declared file and post-init inventory", () => {
    // Given the published recipe YAML.
    // When decoded through the public manifest contract.
    // Then only the Landofile and the existing message are declared.
    expect<unknown>(manifest.files).toEqual([]);
    expect<unknown>(manifest.postInit).toEqual([
      { type: "message", text: "Run 'lando start' inside the new app directory to bring the LEMP stack up." },
    ]);
    expect(manifest.snapshot?.assets).toEqual([]);
    expect(manifest.snapshot?.optionTypes).toEqual({
      php: { kind: "enum", values: ["8.1", "8.2", "8.3", "8.4", "8.5", "8.6"] },
    });
    expect(manifest.snapshot?.defaults).toEqual({ php: "8.4" });
    expect(manifest.prompts?.find(({ name }) => name === "php")?.default).toBe("8.4");
  });

  test("publishes a self-consistent migratable snapshot", async () => {
    // Given the schema-decoded published snapshot.
    // When its canonical content identity is recomputed.
    const digest = await recompiledBundledDigest(manifest);
    // Then identity and migratability agree with the manifest.
    expect<unknown>(digest).toBe(manifest.snapshot?.identity.contentDigest);
    expect(manifest.snapshot?.identity.recipeId).toBe(manifest.id);
    expect(manifest.snapshot?.identity.manifestVersion).toBe(manifest.version);
    expect(fullRecipeMigratability(manifest, "bundled").status).toBe("migratable");
    expect(manifest.snapshot).toEqual(lempSnapshot);
  });

  test.each(["8.4", "8.1", "8.6"])("matches snapshot rendering when php is %s", (php) => {
    // Given the decomposed authoring data without provenance or app name.
    const options = { php };
    const result = Effect.runSync(decomposer.decompose({ ...validInput, options }));
    if (typeof result.fragment === "string") throw new TypeError("Expected an object fragment");
    const { recipe: _recipe, name: _name, ...fragment } = result.fragment;
    // When the declarative snapshot renders once.
    const rendered = Result.getOrThrow(renderRecipeSnapshot(lempSnapshot, options));
    // Then expression-shaped strings remain inert authoring data.
    expect<unknown>(rendered).toEqual(fragment);
  });
});
