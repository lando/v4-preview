import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { RecipeSourceError } from "@lando/sdk/errors";
import { Effect } from "effect";

import { parseInitSourceFlags } from "../../src/cli/commands/init-source.ts";
import { acquireInitRecipe } from "../../src/recipes/acquire.ts";
import { resolveGitRecipeSource } from "../../src/recipes/git-source.ts";
import { flattenRecipe } from "../../src/recipes/manifest/flatten.ts";
import { readRemoteParent } from "../../src/recipes/manifest/parent-source.ts";
import { recipeTsConsent } from "../../src/recipes/ts-consent";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { makeGitRecipeTransport, withRecipeSources } from "../_support/recipe-source-session.ts";

const MANIFEST =
  "id: remote\ntitle: Remote\ndescription: Ref fixture\nversion: 1.0.0\nconfig:\n  runtime: 4\n";
const SHA = "a".repeat(40);
const withRoot = async (body: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "lando-recipe-refs-"));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("recipe git ref propagation", () => {
  for (const input of [
    { source: "github:owner/repo@v1", url: "https://github.com/owner/repo.git" },
    { source: "git+https://example.test/repo.git@v1", url: "https://example.test/repo.git" },
    { source: "git+ssh://git@example.test/repo.git@v1", url: "ssh://git@example.test/repo.git" },
    { source: "git@example.test:repo.git@v1", url: "git@example.test:repo.git" },
    { source: "deploy@git.example.test:team/recipe.git@v1", url: "deploy@git.example.test:team/recipe.git" },
    {
      source: "https://example.test/repo.git@v1#packages/base",
      url: "https://example.test/repo.git",
      path: "packages/base",
    },
    {
      source: "github:owner/repo/packages/base@v1",
      url: "https://github.com/owner/repo.git",
      path: "packages/base",
    },
  ]) {
    test(`passes extends ${input.source} to the transport with its ref`, async () => {
      await withRoot(async (root) => {
        const calls: Array<{ readonly url: string; readonly ref?: string; readonly dest: string }> = [];
        await withRecipeSources(
          {
            root: join(root, "sources"),
            git: makeGitRecipeTransport({
              calls,
              commitSha: SHA,
              manifest: MANIFEST,
              ...(input.path === undefined ? {} : { subpath: input.path }),
            }),
          },
          async ({ session }) => {
            await Effect.runPromise(readRemoteParent(input.source, { sources: session }, []));
            expect(calls[0]?.url).toBe(input.url);
            expect(calls[0]?.ref).toBe("v1");
          },
        );
      });
    });
  }

  for (const selector of [
    { recipe: "github:owner/repo/packages/base@release/web" },
    { recipe: "owner/repo/packages/base@release/web" },
    { recipe: "https://github.com/owner/repo.git@release/web#packages/base" },
    { source: "git", url: "github:owner/repo/packages/base@release/web" },
    { source: "git", url: "git+https://github.com/owner/repo.git@release/web#packages/base" },
  ] as const) {
    test(`init acquires the selected Git recipe from ${JSON.stringify(selector)}`, async () => {
      await withRoot(async (root) => {
        const calls: Array<{ readonly url: string; readonly ref?: string }> = [];
        await withRecipeSources(
          {
            root: join(root, "sources"),
            git: makeGitRecipeTransport({
              calls,
              commitSha: SHA,
              manifest: MANIFEST,
              subpath: "packages/base",
            }),
          },
          async ({ session }) => {
            const { resolution } = await Effect.runPromise(
              acquireInitRecipe(
                {
                  ...selector,
                  cwd: root,
                  sources: session,
                  privateFileAccess: ownerOnlyFileAccess,
                  recipeTsConsent: recipeTsConsent.refuse("caller-not-authorized"),
                },
                parseInitSourceFlags(selector),
                "recipe" in selector ? selector.recipe : selector.url,
                undefined,
              ),
            );
            expect(calls[0]).toMatchObject({ url: "https://github.com/owner/repo.git", ref: "release/web" });
            expect(resolution.source.id).toBe("remote");
            expect(resolution.sources[0]?.evidence.transport).toEqual({ kind: "git", commit: SHA });
          },
        );
      });
    });
  }

  test("explicit Git sources can still name a local repository with a separate recipe path", () => {
    expect(parseInitSourceFlags({ source: "git", url: "/local/repo@main", path: "base" })).toEqual({
      source: "git",
      url: "/local/repo",
      ref: "main",
      path: "base",
    });
  });

  test.each(["https://token@host/repo", "github:owner/repo@--option", "git@host:repo#../escape"])(
    "refuses an unsafe Git recipe before acquisition: %s",
    (url) => {
      expect(() => parseInitSourceFlags({ source: "git", url })).toThrow(RecipeSourceError);
    },
  );

  test.each([`../${basename(process.cwd())}/site`, "C:/../site", "recipes/../C:site"])(
    "refuses an unsafe Git recipe --path before acquisition: %s",
    async (path) => {
      await withRoot(async (root) => {
        const calls: Array<{ readonly url?: string }> = [];
        await withRecipeSources(
          { root: join(root, "sources"), git: makeGitRecipeTransport({ calls }) },
          async ({ session }) => {
            await expect(
              resolveGitRecipeSource({ url: "https://example.test/recipes.git", path, sources: session }),
            ).rejects.toMatchObject({ _tag: "RecipeSourceError", kind: "subpath-invalid" });
            expect(calls).toHaveLength(0);
          },
        );
      });
    },
  );

  test("init --url @ref survives native option parsing and reaches the transport", async () => {
    await withRoot(async (root) => {
      const flags = parseInitSourceFlags({
        source: "git",
        url: "https://example.test/repo.git@v2",
      });
      expect(flags.ref).toBe("v2");
      expect(flags.url).toBe("https://example.test/repo.git");
      const calls: Array<{ readonly url: string; readonly ref?: string }> = [];
      await withRecipeSources(
        {
          root: join(root, "sources"),
          git: makeGitRecipeTransport({ calls, commitSha: SHA, manifest: MANIFEST }),
        },
        async ({ session }) => {
          await resolveGitRecipeSource({
            url: flags.url ?? "",
            sources: session,
            ...(flags.ref === undefined ? {} : { ref: flags.ref }),
          });
          expect(calls.some((c) => c.ref === "v2")).toBe(true);
        },
      );
    });
  });

  test("resolveGitRecipeSource forwards ref to the transport", async () => {
    await withRoot(async (root) => {
      const calls: Array<{ readonly ref?: string }> = [];
      await withRecipeSources(
        {
          root: join(root, "sources"),
          git: makeGitRecipeTransport({ calls, commitSha: SHA, manifest: MANIFEST }),
        },
        async ({ session }) => {
          await resolveGitRecipeSource({
            url: "https://example.test/repo.git",
            ref: "release",
            sources: session,
          });
          expect(calls[0]?.ref).toBe("release");
        },
      );
    });
  });

  test("flattenRecipe remote parent uses the session", async () => {
    await withRoot(async (root) => {
      const calls: Array<{ readonly url: string; readonly ref?: string }> = [];
      await withRecipeSources(
        {
          root: join(root, "sources"),
          git: makeGitRecipeTransport({ calls, commitSha: SHA, manifest: MANIFEST }),
        },
        async ({ session }) => {
          await Effect.runPromise(
            flattenRecipe(
              join(root, "child.yml"),
              {
                id: "child",
                title: "Child",
                description: "c",
                version: "1.0.0",
                extends: "github:owner/repo@v9",
                config: { runtime: 4 },
              },
              { sources: session, recipeTsConsent: recipeTsConsent.refuse("caller-not-authorized") },
            ),
          );
          expect(calls[0]?.ref).toBe("v9");
        },
      );
    });
  });

  for (const ref of ["feat/../x", "bad space"]) {
    test(`rejects unsafe ref ${JSON.stringify(ref)}`, async () => {
      await withRoot(async (root) => {
        await withRecipeSources(
          {
            root: join(root, "sources"),
            git: makeGitRecipeTransport({ commitSha: SHA, manifest: MANIFEST }),
          },
          async ({ session }) => {
            await expect(
              Effect.runPromise(readRemoteParent(`github:owner/repo@${ref}`, { sources: session }, [])),
            ).rejects.toBeInstanceOf(RecipeSourceError);
          },
        );
      });
    });
  }

  test("rejects unsafe transport commit", async () => {
    await withRoot(async (root) => {
      await withRecipeSources(
        {
          root: join(root, "sources"),
          git: makeGitRecipeTransport({ commitSha: "short", manifest: MANIFEST }),
        },
        async ({ session }) => {
          await expect(
            resolveGitRecipeSource({
              url: "https://example.test/repo.git",
              sources: session,
            }),
          ).rejects.toBeInstanceOf(RecipeSourceError);
        },
      );
    });
  });
});
