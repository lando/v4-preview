import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { metaRecipesValidateSpec } from "../../src/cli/command-specs/meta-recipes.ts";
import type { RecipesValidateResult } from "../../src/cli/commands/recipes.ts";
import { renderBuiltInHumanResult } from "../../src/cli/human-result-render.ts";
import { DEFAULT_PHP_VERSION } from "../../src/recipes/builtin/source-php.ts";
import { type RunResult, runSource } from "./subprocess-support.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

const runCli = (args: ReadonlyArray<string>, cwd: string = repoRoot): Promise<RunResult> =>
  runSource({ root: cwd }, args);

const lastJsonLine = (text: string): Record<string, unknown> => {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"));
  const last = lines.at(-1);
  if (last === undefined) throw new Error(`No JSON line found in: ${text}`);
  return JSON.parse(last) as Record<string, unknown>;
};

const writeMinimalRecipeYaml = (dir: string, id: string): void => {
  writeFileSync(
    join(dir, "recipe.yml"),
    [
      `id: ${id}`,
      "title: Test",
      "description: Test recipe.",
      "version: 0.0.1",
      "config:",
      "  lando: ^4",
      "",
    ].join("\n"),
  );
};

describe("meta:recipes:list", () => {
  test("lists bundled recipes including toolbox", async () => {
    const result = await runCli(["meta", "recipes", "list"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("toolbox");
    expect(result.stdout).toContain("Bundled recipes");
  }, 30_000);

  test("bare `recipes` top-level alias routes to the list", async () => {
    const result = await runCli(["recipes"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("toolbox");
  }, 30_000);

  test("--format json emits an ok envelope with the recipe catalog", async () => {
    const result = await runCli(["meta:recipes:list", "--format", "json"]);
    expect(result.exitCode).toBe(0);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe("meta:recipes:list");
    const recipes = (envelope.result as { recipes: ReadonlyArray<{ id: string }> }).recipes;
    expect(recipes.map((entry) => entry.id)).toContain("toolbox");
    expect(recipes.map((entry) => entry.id)).toContain("rails");
  }, 30_000);
});

describe("meta:recipes:describe", () => {
  test.each(["toolbox", "fastapi"])(
    "describes zero-option %s without an authored app-name prompt",
    async (id) => {
      const result = await runCli(["meta", "recipes", "describe", id, "--format", "json"]);
      expect(result.exitCode).toBe(0);
      expect(lastJsonLine(result.stdout)).toMatchObject({
        ok: true,
        command: "meta:recipes:describe",
        result: { id, prompts: [], initializable: true, missingAnswers: [] },
      });
    },
    30_000,
  );

  test("describes bundled lamp option defaults", async () => {
    const result = await runCli(["meta", "recipes", "describe", "lamp", "--format", "json"]);
    expect(result.exitCode).toBe(0);
    expect(lastJsonLine(result.stdout)).toMatchObject({
      ok: true,
      result: {
        id: "lamp",
        prompts: expect.arrayContaining([
          expect.objectContaining({ name: "php", default: DEFAULT_PHP_VERSION }),
          expect.objectContaining({ name: "composer", default: "2" }),
        ]),
      },
    });
  }, 30_000);

  test("describes bundled drupal option constraints for machine callers", async () => {
    const result = await runCli(["meta", "recipes", "describe", "drupal", "--format", "json"]);
    expect(result.exitCode).toBe(0);
    expect(lastJsonLine(result.stdout)).toMatchObject({
      ok: true,
      result: {
        id: "drupal",
        prompts: expect.arrayContaining([
          expect.objectContaining({
            name: "php",
            constraints: expect.arrayContaining([
              expect.objectContaining({
                exclude: ["8.1", "8.2", "8.3", "8.4"],
                message: "Drupal 12 needs PHP 8.5 or newer.",
              }),
            ]),
          }),
          expect.objectContaining({
            name: "database",
            constraints: expect.arrayContaining([
              expect.objectContaining({
                exclude: ["postgres:17", "postgres:16"],
                message: "Drupal 12 needs PostgreSQL 18 or newer.",
              }),
            ]),
          }),
          expect.objectContaining({
            name: "composer",
            constraints: expect.arrayContaining([expect.objectContaining({ exclude: ["2.7.7"] })]),
          }),
        ]),
      },
    });
  }, 30_000);

  test("describes a repo-relative recipe.yml path", async () => {
    const result = await runCli([
      "meta",
      "recipes",
      "describe",
      "core/test/recipes/fixtures/simple-source/recipe.yml",
      "--format",
      "json",
    ]);
    expect(result.exitCode).toBe(0);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe("meta:recipes:describe");
    expect(envelope.result).toMatchObject({ id: "simple-source" });
  }, 30_000);

  test("unknown recipe fails with tagged RecipeManifestNotFoundError", async () => {
    const result = await runCli(["meta", "recipes", "describe", "nope-nothing", "--format", "json"]);
    expect(result.exitCode).toBe(1);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(false);
    expect((envelope.error as { _tag: string })._tag).toBe("RecipeManifestNotFoundError");
  }, 30_000);

  test("local recipe.ts cannot bypass the shared sandbox during describe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lando-recipes-describe-"));
    const marker = join(dir, "executed.txt");
    writeFileSync(
      join(dir, "recipe.ts"),
      [
        'import { execFileSync } from "node:child_process";',
        `execFileSync("touch", [${JSON.stringify(marker)}]);`,
        "export default {",
        `  id: ${JSON.stringify(basename(dir))},`,
        '  title: "Executable",',
        '  description: "Must not execute during describe.",',
        '  version: "0.0.1",',
        '  config: { lando: "^4" },',
        "};",
        "",
      ].join("\n"),
    );

    const result = await runCli(["meta", "recipes", "describe", dir, "--format", "json"]);

    expect(result.exitCode).toBe(1);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(false);
    expect((envelope.error as { _tag: string })._tag).toBe("RecipeManifestParseError");
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  test("local describe rejects directories with both recipe.yml and recipe.ts", async () => {
    const parent = mkdtempSync(join(tmpdir(), "lando-recipes-describe-both-"));
    const dir = join(parent, "both-recipe");
    mkdirSync(dir);
    writeMinimalRecipeYaml(dir, basename(dir));
    writeFileSync(join(dir, "recipe.ts"), "export default {};\n");

    const result = await runCli(["meta", "recipes", "describe", dir, "--format", "json"]);

    expect(result.exitCode).toBe(1);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(false);
    expect((envelope.error as { _tag: string })._tag).toBe("RecipeManifestValidationError");
  }, 30_000);

  test("local describe rejects recipe ids that do not match the directory", async () => {
    const parent = mkdtempSync(join(tmpdir(), "lando-recipes-describe-id-"));
    const dir = join(parent, "mismatch-recipe");
    mkdirSync(dir);
    writeMinimalRecipeYaml(dir, "wrong-recipe");

    const result = await runCli(["meta", "recipes", "describe", dir, "--format", "json"]);

    expect(result.exitCode).toBe(1);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(false);
    expect((envelope.error as { _tag: string })._tag).toBe("RecipeManifestValidationError");
  }, 30_000);

  test("given a child that extends lamp, when describe runs as JSON, then the child id and inherited lamp prompts appear without extends", async () => {
    const result = await runCli([
      "meta",
      "recipes",
      "describe",
      "core/test/recipes/fixtures/extends-lamp-child",
      "--format",
      "json",
    ]);
    expect(result.exitCode, [result.stderr, result.stdout].join("\n")).toBe(0);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(true);
    const described = envelope.result as {
      id: string;
      preview: { readonly messages: readonly string[] };
      prompts: ReadonlyArray<{ name: string; default?: string }>;
    };
    expect(described.id).toBe("extends-lamp-child");
    expect(described.prompts.map((prompt) => prompt.name)).toContain("database");
    expect(described.prompts.find((prompt) => prompt.name === "php")?.default).toBe("8.2");
    expect(described.preview.messages).toContain("Child initialized");
    expect("extends" in described).toBe(false);
  }, 30_000);
});

describe("meta:recipes:validate", () => {
  test("validates a small authored recipe.yml from a repo-relative path", async () => {
    const result = await runCli([
      "meta",
      "recipes",
      "validate",
      "core/test/recipes/fixtures/simple-source/recipe.yml",
      "--format",
      "json",
    ]);
    expect(result.exitCode).toBe(0);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe("meta:recipes:validate");
    expect((envelope.result as { valid: boolean; id: string }).valid).toBe(true);
    expect(envelope.result).toMatchObject({ id: "simple-source" });
  }, 30_000);

  test("validates an inherited recipe.yml from a repo-relative file path", async () => {
    const result = await runCli([
      "meta",
      "recipes",
      "validate",
      "core/test/recipes/fixtures/extends-lamp-child/recipe.yml",
      "--format",
      "json",
    ]);
    expect(result.exitCode, [result.stderr, result.stdout].join("\n")).toBe(0);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe("meta:recipes:validate");
    expect((envelope.result as { valid: boolean; id: string }).valid).toBe(true);
    expect(envelope.result).toMatchObject({ id: "extends-lamp-child" });
  }, 30_000);

  test("rejects an invalid manifest with a tagged error envelope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lando-recipes-validate-"));
    writeFileSync(join(dir, "recipe.yml"), "id: broken\ntitle: Broken\n");
    const result = await runCli(["meta", "recipes", "validate", join(dir, "recipe.yml"), "--format", "json"]);
    expect(result.exitCode).toBe(1);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(false);
    expect((envelope.error as { _tag: string })._tag).toBe("RecipeManifestValidationError");
  }, 30_000);

  test("rejects directories with both recipe.yml and recipe.ts", async () => {
    const parent = mkdtempSync(join(tmpdir(), "lando-recipes-validate-both-"));
    const dir = join(parent, "both-recipe");
    mkdirSync(dir);
    writeMinimalRecipeYaml(dir, basename(dir));
    writeFileSync(join(dir, "recipe.ts"), "export default {};\n");

    const result = await runCli(["meta", "recipes", "validate", dir, "--format", "json"]);

    expect(result.exitCode).toBe(1);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(false);
    expect((envelope.error as { _tag: string })._tag).toBe("RecipeManifestValidationError");
  }, 30_000);

  test("rejects recipe ids that do not match the directory", async () => {
    const parent = mkdtempSync(join(tmpdir(), "lando-recipes-validate-id-"));
    const dir = join(parent, "mismatch-recipe");
    mkdirSync(dir);
    writeMinimalRecipeYaml(dir, "wrong-recipe");

    const result = await runCli(["meta", "recipes", "validate", dir, "--format", "json"]);

    expect(result.exitCode).toBe(1);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(false);
    expect((envelope.error as { _tag: string })._tag).toBe("RecipeManifestValidationError");
  }, 30_000);

  test("missing file fails with RecipeManifestNotFoundError", async () => {
    const result = await runCli([
      "meta",
      "recipes",
      "validate",
      "/tmp/no-such-recipe-dir-xyz",
      "--format",
      "json",
    ]);
    expect(result.exitCode).toBe(1);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(false);
    expect((envelope.error as { _tag: string })._tag).toBe("RecipeManifestNotFoundError");
  }, 30_000);

  test("validates a recipe extending lamp with PHP 8.5 composer constraints without false blocked variants", async () => {
    const parent = makeProcessTestDir("lando-recipes-validate-constrained-");
    const dir = join(parent, "lamp-constrained");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "recipe.yml"),
      [
        "id: lamp-constrained",
        "title: Lamp Constrained",
        "description: Extends lamp with full PHP range and composer constraint.",
        "version: 0.1.0",
        "extends: lamp",
        "options:",
        "  database:",
        "    type:",
        "      kind: enum",
        '      values: ["mariadb:11.4"]',
        '    default: "mariadb:11.4"',
        "    prompt:",
        "      message: Database",
        "config:",
        '  lando: "^4"',
        "",
      ].join("\n"),
    );

    const result = await runCli(["meta", "recipes", "validate", dir, "--format", "json"]);
    expect(result.exitCode, [result.stderr, result.stdout].join("\n")).toBe(0);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.result).toMatchObject({ id: "lamp-constrained", valid: true });
    const variants = (envelope.result as { variants: ReadonlyArray<{ answers: Record<string, unknown> }> })
      .variants;
    expect(variants.some(({ answers }) => answers.php === "8.5" && answers.composer === "2.7.7")).toBe(false);
    expect(variants.some(({ answers }) => answers.php === "8.6" && answers.composer === "2.7.7")).toBe(false);
    expect(variants.some(({ answers }) => answers.php === "8.6" && answers.composer === "2")).toBe(true);
    expect(variants.some(({ answers }) => answers.php === "8.4" && answers.composer === "2.7.7")).toBe(true);
  }, 60_000);

  test("flags a recipe whose combined constraints leave zero choices for a reachable answer", async () => {
    const parent = makeProcessTestDir("lando-recipes-validate-deadend-");
    const dir = join(parent, "deadend-recipe");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "recipe.yml"),
      [
        "id: deadend-recipe",
        "title: Dead End",
        "description: Two constraints exclude every choice when mode is b.",
        "version: 0.1.0",
        "options:",
        "  mode:",
        "    type:",
        "      kind: enum",
        "      values: [a, b]",
        "    default: a",
        "    prompt:",
        "      message: Mode",
        "  target:",
        "    type:",
        "      kind: enum",
        "      values: [x, y]",
        "    default: x",
        "    prompt:",
        "      message: Target",
        "    constraints:",
        "      - when: '{{ eq(options.mode, \"b\") }}'",
        "        exclude: [x]",
        "      - when: '{{ eq(options.mode, \"b\") }}'",
        "        exclude: [y]",
        "config:",
        '  lando: "^4"',
        "",
      ].join("\n"),
    );

    const result = await runCli(["meta", "recipes", "validate", dir, "--format", "json"]);
    expect(result.exitCode).toBe(1);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.result).toMatchObject({
      id: "deadend-recipe",
      valid: false,
      variants: expect.arrayContaining([
        expect.objectContaining({
          status: "blocked",
          stage: "validate",
          answers: { mode: "b", target: "x" },
        }),
      ]),
    });
  }, 60_000);

  test("given a child that extends lamp, when validate runs, then valid is true", async () => {
    const result = await runCli([
      "meta",
      "recipes",
      "validate",
      "core/test/recipes/fixtures/extends-lamp-child",
      "--format",
      "json",
    ]);
    expect(result.exitCode, [result.stderr, result.stdout].join("\n")).toBe(0);
    const envelope = lastJsonLine(result.stdout);
    expect(envelope.ok).toBe(true);
    expect((envelope.result as { valid: boolean; id: string }).valid).toBe(true);
    expect((envelope.result as { id: string }).id).toBe("extends-lamp-child");
  }, 30_000);
});

describe("recipe verb forms share JSON command identity", () => {
  test("space, colon-alias, and canonical forms resolve to the same command", async () => {
    const cases: ReadonlyArray<{ forms: ReadonlyArray<ReadonlyArray<string>>; command: string }> = [
      {
        forms: [["meta:recipes:list"], ["recipes:list"], ["recipes", "list"]],
        command: "meta:recipes:list",
      },
      {
        forms: [
          ["meta:recipes:describe", "toolbox"],
          ["recipes:describe", "toolbox"],
          ["recipes", "describe", "toolbox"],
        ],
        command: "meta:recipes:describe",
      },
      {
        forms: [
          ["meta:recipes:validate", "core/test/recipes/fixtures/simple-source/recipe.yml"],
          ["recipes:validate", "core/test/recipes/fixtures/simple-source/recipe.yml"],
          ["recipes", "validate", "core/test/recipes/fixtures/simple-source/recipe.yml"],
        ],
        command: "meta:recipes:validate",
      },
    ];

    for (const { forms, command } of cases) {
      for (const form of forms) {
        const result = await runCli([...form, "--format", "json"]);
        expect(result.exitCode, form.join(" ")).toBe(0);
        const envelope = lastJsonLine(result.stdout);
        expect(envelope.ok, form.join(" ")).toBe(true);
        expect(envelope.command, form.join(" ")).toBe(command);
      }
    }
  }, 60_000);
});

describe("meta:recipes:validate answer labels", () => {
  test("masks an answer before quoting it, so the lines after a secret stay", async () => {
    // Given
    const value: RecipesValidateResult = {
      valid: false,
      id: "shop",
      source: "shop",
      prompts: 1,
      files: 0,
      lint: { status: "not-checked" },
      variants: [
        {
          status: "blocked",
          answers: { script: "export API_TOKEN=abc123\nnpm run seed\n", key: 'known"value', port: 8080 },
          stage: "encode",
        },
      ],
      fixedOptions: [],
      truncated: false,
      initializable: true,
      readiness: "ready",
      conflicts: [],
      missingAnswers: [],
      historyEligible: true,
    };
    // When
    const write = await Effect.runPromise(
      renderBuiltInHumanResult({
        value,
        resultSchema: metaRecipesValidateSpec.resultSchema,
        render: (result, ctx) => metaRecipesValidateSpec.render?.(result, undefined, ctx),
        renderContext: {
          mode: "plain",
          format: "text",
          columns: undefined,
          isTTY: false,
          colorMode: "never",
        },
        hostEnv: {},
        redactionTokens: ['known"value'],
      }).pipe(Effect.provideService(RedactionService, makeRedactionService())),
    );
    // Then
    expect(write).toMatchObject({
      channel: "stdout",
      text: expect.stringContaining(
        String.raw`script="export API_TOKEN=[redacted]\nnpm run seed\n", key="[redacted]", port=8080: preparation blocked at encode.`,
      ),
    });
  });
});
