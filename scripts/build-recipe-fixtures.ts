#!/usr/bin/env bun
import { resolve } from "node:path";
import { Effect } from "effect";
import { loadRecipeEncoder } from "../core/src/cli/commands/init-preparation.ts";
import { RecipeFixtureError, renderRecipeFixture } from "../core/src/recipes/recipe-fixture.ts";
import { discoverRecipeFixtureSpecs, recipeFixtureLandofilePath } from "./recipe-fixture-specs.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

export const buildRecipeFixtures = async (root = REPO_ROOT): Promise<ReadonlyArray<string>> => {
  const encoder = await loadRecipeEncoder();
  const outputs: string[] = [];
  for (const specPath of await discoverRecipeFixtureSpecs(root)) {
    const content = await Bun.file(resolve(root, specPath)).text();
    const text = await Effect.runPromise(
      renderRecipeFixture({ specPath, content, repositoryRoot: root, encoder }),
    );
    const outputPath = recipeFixtureLandofilePath(specPath);
    await Bun.write(resolve(root, outputPath), text);
    outputs.push(outputPath);
  }
  return outputs.sort((a, b) => a.localeCompare(b));
};

if (import.meta.main) {
  try {
    process.stdout.write(`${JSON.stringify(await buildRecipeFixtures(REPO_ROOT), null, 2)}\n`);
  } catch (error) {
    if (error instanceof RecipeFixtureError) {
      process.stderr.write(`${error._tag}: ${error.message}\n${error.remediation}\n`);
    } else {
      process.stderr.write(
        `${error instanceof Error ? (error.stack ?? error.message) : JSON.stringify(error, null, 2)}\n`,
      );
    }
    process.exitCode = 1;
  }
}
