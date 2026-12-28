import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  NotImplementedError,
  RecipeManifestNotFoundError,
  RecipeManifestParseError,
  RecipeManifestValidationError,
} from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";

import { bundledRecipe } from "../_support/bundled-recipe.ts";
import { withEnvVar } from "../_support/temp-cwd.ts";

const { source: nodePostgresRecipeSource, manifestYaml: nodePostgresRecipeYaml } =
  bundledRecipe("node-postgres");

import { resolveRecipeRef } from "../../src/recipes/source.ts";
import { recipeTsConsent } from "../../src/recipes/ts-consent";

const refuseRecipeTs = recipeTsConsent.refuse("caller-not-authorized");

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-recipe-source-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runResolve = async (ref: string, cwd: string) =>
  Effect.runPromiseExit(resolveRecipeRef(ref, { cwd, recipeTsConsent: refuseRecipeTs }));

const expectFailure = <E>(exit: Exit.Exit<unknown, E>): E => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("expected failure");
  const failure = Cause.findErrorOption(exit.cause);
  expect(failure._tag).toBe("Some");
  if (failure._tag !== "Some") throw new Error("expected tagged failure");
  return failure.value;
};

describe("resolveRecipeRef — built-in (bundled) discovery", () => {
  test("bare id resolves to the bundled node-postgres recipe", async () => {
    const exit = await runResolve("node-postgres", process.cwd());
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    expect(exit.value.id).toBe("node-postgres");
    expect(exit.value.source).toBe(nodePostgresRecipeSource);
    expect(exit.value.manifestYaml).toBe(nodePostgresRecipeYaml);
    expect(exit.value.root).toBeUndefined();
  });

  test("unknown bare id fails with RecipeManifestNotFoundError listing known ids", async () => {
    const exit = await runResolve("definitely-not-a-real-recipe", process.cwd());
    const failure = expectFailure(exit);
    expect(failure).toBeInstanceOf(RecipeManifestNotFoundError);
    if (failure instanceof RecipeManifestNotFoundError) {
      expect(failure.source).toBe("definitely-not-a-real-recipe");
      expect(failure.message).toContain('Unknown built-in recipe "definitely-not-a-real-recipe"');
      expect(failure.message).toContain("node-postgres");
    }
  });
});

describe("resolveRecipeRef — local cwd discovery", () => {
  test("a native home-relative recipe resolves under home, not a literal ~ in the working directory", async () => {
    await withTempCwd(async (cwd) => {
      const home = join(cwd, "home");
      const ref = join("~", "starter");
      const manifest = join(home, "starter", "recipe.yml");
      await Bun.write(manifest, "id: starter\n");
      await Bun.write(join(cwd, ref, "recipe.yml"), "id: starter\n");

      const exit = await withEnvVar("HOME", home, () => runResolve(ref, cwd));
      expect(exit).toMatchObject({ _tag: "Success", value: { source: manifest } });
    });
  });

  test("./relative path resolves recipe.yml under that directory", async () => {
    await withTempCwd(async (dir) => {
      const recipeDir = join(dir, "my-recipe");
      await Bun.write(
        join(recipeDir, "recipe.yml"),
        `id: my-recipe
title: My Recipe
description: A local recipe.
version: 0.0.1
`,
      );

      const exit = await runResolve("./my-recipe", dir);
      expect(Exit.isSuccess(exit)).toBe(true);
      if (!Exit.isSuccess(exit)) return;
      expect(exit.value.id).toBe("./my-recipe");
      expect(exit.value.source).toBe(resolve(recipeDir, "recipe.yml"));
      expect(exit.value.root).toBe(recipeDir);
      expect(exit.value.manifestYaml).toContain("id: my-recipe");
    });
  });

  test("absolute path resolves recipe.yml under that directory", async () => {
    await withTempCwd(async (dir) => {
      const recipeDir = join(dir, "abs-recipe");
      await Bun.write(
        join(recipeDir, "recipe.yml"),
        `id: abs-recipe
title: Absolute
description: Resolved via absolute path.
version: 0.0.1
`,
      );

      const exit = await runResolve(recipeDir, "/tmp");
      expect(Exit.isSuccess(exit)).toBe(true);
      if (!Exit.isSuccess(exit)) return;
      expect(exit.value.source).toBe(resolve(recipeDir, "recipe.yml"));
      expect(exit.value.root).toBe(recipeDir);
    });
  });

  test("local recipe.yml with id mismatching directory basename fails with RecipeManifestValidationError", async () => {
    await withTempCwd(async (dir) => {
      const recipeDir = join(dir, "expected-id");
      await Bun.write(
        join(recipeDir, "recipe.yml"),
        `id: wrong-id
title: Mismatch
description: id does not match directory basename.
version: 0.0.1
`,
      );

      const exit = await runResolve("./expected-id", dir);
      const failure = expectFailure(exit);
      expect(failure).toBeInstanceOf(RecipeManifestValidationError);
      if (failure instanceof RecipeManifestValidationError) {
        expect(failure.source).toBe(resolve(recipeDir, "recipe.yml"));
        expect(failure.message).toContain('"wrong-id"');
        expect(failure.message).toContain('"expected-id"');
        expect(failure.issues.length).toBeGreaterThan(0);
        expect(failure.issues[0]).toMatchObject({
          path: ["id"],
          message: '"wrong-id" must equal directory basename "expected-id"',
        });
      }
    });
  });

  test.each(['"quoted-id"', String.raw`"quoted\x2did"`])(
    "quoted recipe id is decoded before the basename comparison: %s",
    async (id) => {
      await withTempCwd(async (dir) => {
        const recipeDir = join(dir, "quoted-id");
        await Bun.write(
          join(recipeDir, "recipe.yml"),
          `id: ${id}
title: Quoted
description: id wrapped in double quotes.
version: 0.0.1
`,
        );
        const exit = await runResolve("./quoted-id", dir);
        expect(Exit.isSuccess(exit)).toBe(true);
      });
    },
  );

  test("local path missing recipe.yml fails with RecipeManifestNotFoundError", async () => {
    await withTempCwd(async (dir) => {
      const recipeDir = join(dir, "empty");
      await writeFile(join(dir, "marker"), "");
      await rm(join(dir, "marker"));
      await Bun.write(join(recipeDir, ".keep"), "");
      const exit = await runResolve("./empty", dir);
      const failure = expectFailure(exit);
      expect(failure).toBeInstanceOf(RecipeManifestNotFoundError);
      if (failure instanceof RecipeManifestNotFoundError) {
        expect(failure.source).toBe(resolve(recipeDir, "recipe.yml"));
        expect(failure.message).toContain("recipe.ts");
      }
    });
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["recipe.yml", "recipe.ts"])(
    "a local %s that exists but can't be read fails with RecipeManifestParseError",
    async (file) => {
      await withTempCwd(async (dir) => {
        const manifest = join(dir, "locked", file);
        await Bun.write(manifest, "id: locked\n");
        await chmod(manifest, 0o000);
        const failure = expectFailure(await runResolve("./locked", dir));
        expect(failure).toBeInstanceOf(RecipeManifestParseError);
        expect(failure).toMatchObject({ source: manifest, cause: { code: "EACCES" } });
      });
    },
  );
});

describe("resolveRecipeRef — deferred remote sources", () => {
  const REMOTE_REFS: ReadonlyArray<{ readonly scheme: string; readonly ref: string }> = [
    { scheme: "github", ref: "github:lando/wordpress" },
    { scheme: "github", ref: "github:lando/wordpress/path@main" },
    { scheme: "git", ref: "git+https://example.test/repo.git" },
    { scheme: "git", ref: "git+ssh://git@example.test/repo.git" },
    { scheme: "git", ref: "git@example.test:lando/wordpress.git" },
    { scheme: "git", ref: "git://example.test/repo.git" },
    { scheme: "npm", ref: "npm:@lando/recipe-wordpress" },
    { scheme: "npm", ref: "npm:@lando/recipe-wordpress@1.2.3" },
    { scheme: "registry", ref: "registry:wordpress" },
    { scheme: "registry", ref: "registry:wordpress@1.0.0" },
    { scheme: "unknown", ref: "tarball:https://example.test/recipe.tgz" },
    { scheme: "unknown", ref: "https://example.test/recipe.tgz" },
    { scheme: "unknown", ref: "http://example.test/recipe.tar.gz" },
  ];

  for (const { scheme, ref } of REMOTE_REFS) {
    test(`${ref} fails with NotImplementedError + remediation`, async () => {
      const exit = await runResolve(ref, process.cwd());
      const failure = expectFailure(exit);
      expect(failure).toBeInstanceOf(NotImplementedError);
      if (failure instanceof NotImplementedError) {
        expect(failure.commandId).toBe("recipe.source.resolve");
        expect(failure.remediation).toContain("--source=git");
        expect(failure.message).toContain(`"${scheme}"`);
        expect(failure.message).toContain(`"${ref}"`);
      }
    });
  }
});

describe("resolveRecipeRef — determinism (no network access)", () => {
  test("resolution does not perform any network IO (no spawned curl/wget/git/etc.)", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (): Promise<Response> => {
        throw new Error("network IO is not allowed during recipe source resolution");
      },
      { preconnect: originalFetch.preconnect },
    );
    try {
      const exit = await runResolve("node-postgres", process.cwd());
      expect(Exit.isSuccess(exit)).toBe(true);

      const remoteExit = await runResolve("github:lando/wordpress", process.cwd());
      const failure = expectFailure(remoteExit);
      expect(failure).toBeInstanceOf(NotImplementedError);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("resolveRecipeRef — malformed inputs", () => {
  test("empty string fails with NotImplementedError", async () => {
    const exit = await runResolve("", process.cwd());
    const failure = expectFailure(exit);
    expect(failure).toBeInstanceOf(NotImplementedError);
  });

  test("ref with uppercase letters falls through to unsupported scheme", async () => {
    const exit = await runResolve("NotABuiltinId", process.cwd());
    const failure = expectFailure(exit);
    expect(failure).toBeInstanceOf(NotImplementedError);
    if (failure instanceof NotImplementedError) {
      expect(failure.message).toContain('"unknown"');
    }
  });
});
