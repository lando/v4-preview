import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RAILS_GEMFILE } from "../../src/recipes/builtin/rails/scaffold.ts";
import { initAppWithOwnerOnlyFileAccess as initApp } from "../_support/private-file-access.ts";
import { makeGitRecipeTransport, withRecipeSources } from "../_support/recipe-source-session.ts";
import { externalRecipeSource, externalRecipeYaml } from "./fixtures/external-source.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const fixture = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "external-origins-")));
  roots.push(root);
  return {
    root,
    recipe: join(root, "external"),
    options: {
      cwd: root,
      full: false,
      name: "origin-app",
      destination: join(root, "app"),
      nonInteractive: true,
      userDataRoot: join(root, "data"),
    },
  };
};

test("inherited files read their declaring parent rather than child shadows", async () => {
  // Given
  const { root, recipe, options } = await fixture();
  const child = externalRecipeSource();
  await Bun.write(
    join(root, "parent/recipe.yml"),
    "id: parent\ntitle: Parent\ndescription: Parent\nversion: 1.0.0\nconfig:\n  runtime: 4\nfiles:\n  - src: asset.txt\n    dest: notice.txt\n",
  );
  await Bun.write(join(root, "parent/asset.txt"), "parent bytes");
  await Bun.write(join(recipe, "asset.txt"), "child shadow");
  await Bun.write(join(recipe, "recipe.yml"), `${externalRecipeYaml(child)}extends: ../parent\n`);
  // When
  const result = await initApp({ ...options, recipe });
  // Then
  expect(await Bun.file(join(result.directory, "notice.txt")).text()).toBe("parent bytes");
});

test("explicit bundled parent assets retain the bundled declaring origin", async () => {
  // Given
  const { recipe, options } = await fixture();
  const child = externalRecipeSource();
  await Bun.write(join(recipe, "Gemfile"), "child shadow");
  await Bun.write(join(recipe, "recipe.yml"), `${externalRecipeYaml(child)}extends: rails\n`);
  // When
  const result = await initApp({ ...options, recipe });
  // Then
  expect(await Bun.file(join(result.directory, "Gemfile")).text()).toBe(RAILS_GEMFILE);
});

test("remote initial local-parent hop is jailed to its published acquisition root", async () => {
  const { root, options } = await fixture();
  await Bun.write(
    join(root, "parent/recipe.yml"),
    "id: parent\ntitle: Parent\ndescription: Parent\nversion: 1.0.0\nconfig:\n  runtime: 4\n",
  );
  await withRecipeSources(
    {
      root: join(root, "sources"),
      git: makeGitRecipeTransport({
        commitSha: "a".repeat(40),
        manifest: `id: external\ntitle: External\ndescription: Jailed\nversion: 1.0.0\nconfig:\n  runtime: 4\nextends: ${join(root, "parent")}\n`,
      }),
    },
    async ({ session, store }) => {
      await expect(
        initApp({
          ...options,
          source: "git",
          url: "https://example.test/r.git",
          sources: session,
          recipeSourceStore: store,
        }),
      ).rejects.toMatchObject({ _tag: "RecipeExtendsError", kind: "parent-not-found" });
    },
  );
});

test("remote initial local-parent hop never executes recipe.ts", async () => {
  const { root, options } = await fixture();
  await withRecipeSources(
    {
      root: join(root, "sources"),
      git: {
        fetch: async ({ dest }) => {
          await Bun.write(
            join(dest, "recipe.yml"),
            "id: external\ntitle: External\ndescription: Jailed\nversion: 1.0.0\nconfig:\n  runtime: 4\nextends: ./parent\n",
          );
          await Bun.write(join(dest, "parent/recipe.ts"), "throw new Error('must not run');");
          return { commit: "b".repeat(40) };
        },
      },
    },
    async ({ session, store }) => {
      await expect(
        initApp({
          ...options,
          source: "git",
          url: "https://example.test/r.git",
          sources: session,
          recipeSourceStore: store,
        }),
      ).rejects.toMatchObject({
        _tag: "RecipeManifestValidationError",
        source: expect.stringContaining("parent"),
        issues: [{ path: ["extends"], message: "Remote extends hops load YAML only." }],
      });
    },
  );
});

test.each([false, true])(
  "rejects a remote TS declaration whether or not YAML is present: %s",
  async (yaml) => {
    const { root, options } = await fixture();
    await withRecipeSources(
      {
        root: join(root, "sources"),
        git: {
          fetch: async ({ dest }) => {
            if (yaml) await Bun.write(join(dest, "recipe.yml"), externalRecipeYaml(externalRecipeSource()));
            await Bun.write(join(dest, "recipe.ts"), "");
            return { commit: "c".repeat(40) };
          },
        },
      },
      async ({ session, store }) => {
        await expect(
          initApp({
            ...options,
            source: "git",
            url: "https://example.test/r.git",
            sources: session,
            recipeSourceStore: store,
          }),
        ).rejects.toMatchObject({
          _tag: "RecipeManifestValidationError",
          message: "Remote recipes must ship recipe.yml without a recipe.ts.",
        });
      },
    );
  },
);

test("remote subpath can inherit YAML siblings within the published acquisition root", async () => {
  const { root, options } = await fixture();
  const child = externalRecipeYaml(externalRecipeSource());
  await withRecipeSources(
    {
      root: join(root, "sources"),
      git: {
        fetch: async ({ dest }) => {
          await Bun.write(join(dest, "recipes/external/recipe.yml"), `${child}extends: ../parent\n`);
          await Bun.write(
            join(dest, "recipes/parent/recipe.yml"),
            "id: parent\ntitle: Parent\ndescription: Parent\nversion: 1.0.0\nconfig:\n  runtime: 4\n",
          );
          return { commit: "c".repeat(40) };
        },
      },
    },
    async ({ session, store }) => {
      const result = await initApp({
        ...options,
        source: "git",
        path: "recipes/external",
        url: "https://example.test/r.git",
        sources: session,
        recipeSourceStore: store,
      });
      expect(await Bun.file(join(result.directory, ".lando.yml")).text()).toContain("alpine:3.21");
    },
  );
});
