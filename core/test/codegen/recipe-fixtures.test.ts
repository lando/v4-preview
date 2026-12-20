import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseLandofile } from "@lando/sdk/landofile";
import { Effect, Schema } from "effect";
import { buildRecipeFixtures } from "../../../scripts/build-recipe-fixtures.ts";
import { discoverRecipeFixtureSpecs } from "../../../scripts/recipe-fixture-specs.ts";

const withTempRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-recipe-fixtures-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
};

const writeSpec = async (root: string, relativeSpec: string, content: string): Promise<void> => {
  const path = join(root, relativeSpec);
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, content);
};

const Rendered = Schema.Struct({
  name: Schema.String,
  services: Schema.Struct({
    web: Schema.Struct({
      environment: Schema.Record(Schema.String, Schema.String),
    }),
  }),
});

describe("buildRecipeFixtures", () => {
  test("discovers specs in sorted order and writes idempotent sibling Landofiles", async () => {
    await withTempRoot(async (root) => {
      // Given: two recipe fixture specs across guides.
      await writeSpec(
        root,
        "docs/guides/zeta/fixtures/zeta-app/recipe-fixture.yml",
        "recipe: node-ts\nname: zeta-app\n",
      );
      await writeSpec(
        root,
        "docs/guides/alpha/fixtures/alpha-app/recipe-fixture.yml",
        `recipe: node-ts
name: alpha-app
overlay:
  services:
    web:
      environment:
        EXTRA: "value"
`,
      );

      // When: specs are discovered and generated twice.
      expect(await discoverRecipeFixtureSpecs(root)).toEqual([
        "docs/guides/alpha/fixtures/alpha-app/recipe-fixture.yml",
        "docs/guides/zeta/fixtures/zeta-app/recipe-fixture.yml",
      ]);
      const first = await buildRecipeFixtures(root);
      const firstContent = await readFile(
        join(root, "docs/guides/alpha/fixtures/alpha-app/.lando.yml"),
        "utf8",
      );
      const second = await buildRecipeFixtures(root);

      // Then: each spec writes its sibling Landofile with the overlay merged into the recipe.
      expect(first).toEqual([
        "docs/guides/alpha/fixtures/alpha-app/.lando.yml",
        "docs/guides/zeta/fixtures/zeta-app/.lando.yml",
      ]);
      expect(second).toEqual(first);
      expect(await readFile(join(root, "docs/guides/alpha/fixtures/alpha-app/.lando.yml"), "utf8")).toBe(
        firstContent,
      );
      const parsed = await Effect.runPromise(
        parseLandofile({
          file: "docs/guides/alpha/fixtures/alpha-app/.lando.yml",
          cwd: root,
          content: firstContent,
        }),
      );
      const rendered = Schema.decodeUnknownSync(Rendered)(parsed);
      expect(rendered.name).toBe("alpha-app");
      expect(rendered.services.web.environment.EXTRA).toBe("value");
    });
  });

  test("returns no outputs when the tree has no recipe fixture specs", async () => {
    await withTempRoot(async (root) => {
      expect(await discoverRecipeFixtureSpecs(root)).toEqual([]);
      expect(await buildRecipeFixtures(root)).toEqual([]);
    });
  });
});
