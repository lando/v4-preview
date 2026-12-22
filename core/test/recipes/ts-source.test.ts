import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InteractionService } from "@lando/sdk/services";
import { Cause, Effect, Exit } from "effect";
import { parseResolvedRecipe } from "../../src/recipes/acquire";
import { resolveRecipeSource } from "../../src/recipes/resolved-source";
import { resolveRecipeRef } from "../../src/recipes/source";
import { type RecipeTsConsent, recipeTsConsent } from "../../src/recipes/ts-consent";

const withRoot = async (run: (root: string) => Promise<void>) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "recipe-ts-source-")));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const refuseRecipeTs = recipeTsConsent.refuse("caller-not-authorized");

// A terminal that records each recipe.ts question and gives one answer, or never answers.
const terminal = (answer: Effect.Effect<boolean>, asked: string[] = []): RecipeTsConsent => ({
  _tag: "ask",
  interaction: InteractionService.of({
    id: "test",
    isInteractive: Effect.succeed(true),
    prompt: () => Effect.die("unexpected prompt"),
    promptAll: () => Effect.die("unexpected promptAll"),
    confirm: (spec) => Effect.sync(() => asked.push(spec.message)).pipe(Effect.andThen(answer)),
    select: () => Effect.die("unexpected select"),
    secret: () => Effect.die("unexpected secret"),
  }),
});

const source = {
  id: "recipe",
  title: "Recipe",
  description: "TypeScript source",
  version: "1.0.0",
  config: {},
};

test("loads the host SDK author helper when a local directory has no dependency install", async () => {
  await withRoot(async (root) => {
    await Bun.write(
      join(root, "recipe/recipe.ts"),
      `import { defineRecipe } from "@lando/sdk/schema"; export default defineRecipe(${JSON.stringify(source)});`,
    );
    const acquired = await Effect.runPromise(
      resolveRecipeRef("./recipe", { cwd: root, recipeTsConsent: recipeTsConsent.granted }),
    );
    expect(acquired.authoredSource).toEqual(source);
    expect(acquired.evaluation).toBe("typescript");
  });
});

test("evaluates a local factory once per acquisition even when its carrier is copied and resolved twice", async () => {
  await withRoot(async (root) => {
    const counter = join(root, "recipe/count");
    await Bun.write(
      join(root, "recipe/recipe.ts"),
      `export default async () => {
      const file = Bun.file(${JSON.stringify(counter)});
      const count = await file.exists() ? Number(await file.text()) : 0;
      await Bun.write(${JSON.stringify(counter)}, String(count + 1));
      return ${JSON.stringify(source)};
    };`,
    );
    const acquired = await Effect.runPromise(
      resolveRecipeRef("./recipe", { cwd: root, recipeTsConsent: recipeTsConsent.granted }),
    );
    const first = await Effect.runPromise(
      resolveRecipeSource({ ...acquired }, { recipeTsConsent: refuseRecipeTs }),
    );
    const second = await Effect.runPromise(
      resolveRecipeSource(structuredClone(acquired), { recipeTsConsent: refuseRecipeTs }),
    );
    expect(await Bun.file(counter).text()).toBe("1");
    expect(first.historyEligible).toBe(false);
    expect(second.source).toEqual(first.source);
    await Effect.runPromise(
      resolveRecipeRef("./recipe", { cwd: root, recipeTsConsent: recipeTsConsent.granted }),
    );
    expect(await Bun.file(counter).text()).toBe("2");
  });
});

test("marks a YAML child ineligible for history when its ancestor evaluated TypeScript", async () => {
  await withRoot(async (root) => {
    await Bun.write(join(root, "recipe/recipe.ts"), `export default ${JSON.stringify(source)};`);
    await Bun.write(
      join(root, "child/recipe.yml"),
      "id: child\ntitle: Child\ndescription: Child\nversion: 1.0.0\nconfig:\nextends: ../recipe\n",
    );
    const resolution = await Effect.runPromise(
      resolveRecipeRef("./child", { cwd: root, recipeTsConsent: refuseRecipeTs }).pipe(
        Effect.flatMap((resolved) =>
          resolveRecipeSource(resolved, { recipeTsConsent: recipeTsConsent.granted }),
        ),
      ),
    );
    expect(resolution.historyEligible).toBe(false);
    expect(resolution.sources.map(({ evaluation }) => evaluation)).toEqual(["typescript", "declarative"]);
  });
});

for (const fixture of [
  {
    name: "missing version",
    code: 'export default { id: "recipe", title: "Recipe", description: "Missing", config: {} };',
    tag: "RecipeManifestValidationError",
  },
  {
    name: "mismatched id",
    code: `export default ${JSON.stringify({ ...source, id: "wrong" })};`,
    tag: "RecipeManifestValidationError",
  },
  {
    name: "authored snapshot",
    code: `export default ${JSON.stringify({ ...source, snapshot: {} })};`,
    tag: "RecipeManifestValidationError",
  },
  {
    name: "authored prompts",
    code: `export default ${JSON.stringify({ ...source, prompts: [] })};`,
    tag: "RecipeManifestValidationError",
  },
  { name: "missing default export", code: "export const recipe = {};", tag: "RecipeManifestParseError" },
  { name: "invalid syntax", code: "export default { <<<", tag: "RecipeManifestParseError" },
  {
    name: "require call",
    code: `const parser = require("parse"); export default ${JSON.stringify(source)};`,
    tag: "RecipeManifestParseError",
  },
  {
    name: "host subprocess import",
    code: `import { execSync } from "node:child_process"; export default ${JSON.stringify(source)};`,
    tag: "RecipeManifestParseError",
  },
]) {
  test(`rejects ${fixture.name} at the local TS boundary`, async () => {
    await withRoot(async (root) => {
      await Bun.write(join(root, "recipe/recipe.ts"), fixture.code);
      await expect(
        Effect.runPromise(
          resolveRecipeRef("./recipe", { cwd: root, recipeTsConsent: recipeTsConsent.granted }),
        ),
      ).rejects.toMatchObject({
        _tag: fixture.tag,
      });
    });
  });
}

test("rejects ambiguous local author files before evaluating TypeScript", async () => {
  await withRoot(async (root) => {
    await Bun.write(join(root, "recipe/recipe.ts"), `export default ${JSON.stringify(source)};`);
    await Bun.write(join(root, "recipe/recipe.yml"), "id: recipe\n");
    await expect(
      Effect.runPromise(
        resolveRecipeRef("./recipe", { cwd: root, recipeTsConsent: recipeTsConsent.granted }),
      ),
    ).rejects.toMatchObject({
      _tag: "RecipeManifestValidationError",
    });
  });
});

test("rejects a directory with no author file", async () => {
  await withRoot(async (root) => {
    await Bun.write(join(root, "recipe/.keep"), "");
    await expect(
      Effect.runPromise(
        resolveRecipeRef("./recipe", { cwd: root, recipeTsConsent: recipeTsConsent.granted }),
      ),
    ).rejects.toMatchObject({
      _tag: "RecipeManifestNotFoundError",
    });
  });
});

test("refuses a root or inherited local TypeScript source without consent, naming why and where", async () => {
  await withRoot(async (root) => {
    const recipePath = join(root, "recipe/recipe.ts");
    await Bun.write(recipePath, `export default ${JSON.stringify(source)};`);
    await Bun.write(
      join(root, "child/recipe.yml"),
      "id: child\ntitle: Child\ndescription: Child\nversion: 1.0.0\nconfig:\nextends: ../recipe\n",
    );
    await expect(
      Effect.runPromise(resolveRecipeRef("./recipe", { cwd: root, recipeTsConsent: refuseRecipeTs })),
    ).rejects.toMatchObject({
      _tag: "RecipeTrustRequiredError",
      reason: "caller-not-authorized",
      path: recipePath,
    });
    await expect(
      Effect.runPromise(
        resolveRecipeRef("./recipe", {
          cwd: root,
          recipeTsConsent: recipeTsConsent.refuse("non-interactive"),
        }),
      ),
    ).rejects.toMatchObject({ _tag: "RecipeTrustRequiredError", reason: "non-interactive" });
    const child = await Effect.runPromise(
      resolveRecipeRef("./child", { cwd: root, recipeTsConsent: refuseRecipeTs }),
    );
    const asked: string[] = [];
    await expect(
      Effect.runPromise(
        resolveRecipeSource(child, { recipeTsConsent: terminal(Effect.succeed(false), asked) }),
      ),
    ).rejects.toMatchObject({ _tag: "RecipeTrustRequiredError", reason: "declined", path: recipePath });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(recipePath);
  });
});

test("asks about the recipe's direct imports, bounded and escaped, before evaluating it", async () => {
  await withRoot(async (root) => {
    const recipePath = join(root, "recipe/recipe.ts");
    const helpers = Array.from({ length: 11 }, (_, index) => `./helper-${index}.ts`);
    await Bun.write(
      recipePath,
      [
        'import "./evil\\u001b[31m.ts";',
        ...helpers.map((helper) => `import "${helper}";`),
        `export default ${JSON.stringify(source)};`,
      ].join("\n"),
    );
    const asked: string[] = [];
    await expect(
      Effect.runPromise(
        resolveRecipeRef("./recipe", { cwd: root, recipeTsConsent: terminal(Effect.succeed(false), asked) }),
      ),
    ).rejects.toMatchObject({ reason: "declined" });
    expect(asked[0]?.split("\n")).toEqual([
      `Evaluate ${recipePath} as trusted TypeScript on this host?`,
      "It imports:",
      "  ./evil\\u001b[31m.ts",
      ...helpers.slice(0, 9).map((helper) => `  ${helper}`),
      "  and 2 more",
      "Those modules and their own dependencies run too.",
    ]);
  });
});

test("cancels a pending inherited TypeScript authorization during init acquisition", async () => {
  await withRoot(async (root) => {
    await Bun.write(join(root, "recipe/recipe.ts"), `export default ${JSON.stringify(source)};`);
    await Bun.write(
      join(root, "child/recipe.yml"),
      "id: child\ntitle: Child\ndescription: Child\nversion: 1.0.0\nconfig:\nextends: ../recipe\n",
    );
    const child = await Effect.runPromise(
      resolveRecipeRef("./child", { cwd: root, recipeTsConsent: refuseRecipeTs }),
    );
    const entered = Promise.withResolvers<void>();
    const controller = new AbortController();
    const result = Effect.runPromiseExit(
      parseResolvedRecipe(child, {
        signal: controller.signal,
        recipeTsConsent: terminal(Effect.sync(() => entered.resolve()).pipe(Effect.andThen(Effect.never))),
      }),
    );
    try {
      await Effect.runPromise(Effect.promise(() => entered.promise).pipe(Effect.timeout("1 second")));
      controller.abort();
      const exit = await result;
      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    } finally {
      controller.abort();
    }
  });
});
