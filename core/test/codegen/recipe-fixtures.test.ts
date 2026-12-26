import { describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

  test("prints the fix to stderr when a spec names an unknown recipe", async () => {
    await withTempRoot(async (root) => {
      const repositoryRoot = resolve(import.meta.dirname, "../../..");
      const script = "scripts/build-recipe-fixtures.ts";
      const spec = "docs/guides/demo/fixtures/demo/recipe-fixture.yml";
      await writeSpec(root, spec, "recipe: missing\nname: demo\n");
      await mkdir(join(root, "scripts"));
      await Promise.all([
        copyFile(join(repositoryRoot, script), join(root, script)),
        copyFile(
          join(repositoryRoot, "scripts/recipe-fixture-specs.ts"),
          join(root, "scripts/recipe-fixture-specs.ts"),
        ),
        symlink(join(repositoryRoot, "core"), join(root, "core"), "dir"),
        symlink(join(repositoryRoot, "node_modules"), join(root, "node_modules"), "dir"),
      ]);

      const { exitCode, stderr } = Bun.spawnSync([process.execPath, "run", script], {
        cwd: root,
        stdout: "ignore",
        stderr: "pipe",
      });

      expect(exitCode).toBe(1);
      const [diagnostic, ...remediation] = stderr.toString().split(/\r?\n/u);
      expect(diagnostic).toContain(spec);
      expect(remediation.join("\n")).toMatch(/\blaravel\b/u);
    });
  });
});
