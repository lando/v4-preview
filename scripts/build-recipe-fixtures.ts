#!/usr/bin/env bun
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import { loadRecipeEncoder } from "../core/src/cli/commands/init-preparation.ts";
import { RECIPE_FIXTURE_FILE_NAME } from "../core/src/docs/guide-compiler/fixtures.ts";
import { renderRecipeFixture } from "../core/src/recipes/recipe-fixture.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const LANDOFILE_NAME = ".lando.yml";

export const discoverRecipeFixtureSpecs = async (root = REPO_ROOT): Promise<ReadonlyArray<string>> =>
  [
    ...new Bun.Glob(`docs/guides/**/fixtures/**/${RECIPE_FIXTURE_FILE_NAME}`).scanSync({
      cwd: root,
      dot: true,
    }),
  ]
    .map((path) => path.replaceAll("\\", "/"))
    .sort((a, b) => a.localeCompare(b));

export const buildRecipeFixtures = async (root = REPO_ROOT): Promise<ReadonlyArray<string>> => {
  const encoder = await loadRecipeEncoder();
  const outputs: string[] = [];
  for (const specPath of await discoverRecipeFixtureSpecs(root)) {
    const content = await Bun.file(resolve(root, specPath)).text();
    const text = await Effect.runPromise(
      renderRecipeFixture({ specPath, content, repositoryRoot: root, encoder }),
    );
    const outputPath = join(dirname(specPath), LANDOFILE_NAME).replaceAll("\\", "/");
    await Bun.write(resolve(root, outputPath), text);
    outputs.push(outputPath);
  }
  return outputs.sort((a, b) => a.localeCompare(b));
};

if (import.meta.main) {
  try {
    process.stdout.write(`${JSON.stringify(await buildRecipeFixtures(REPO_ROOT), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : JSON.stringify(error, null, 2)}\n`,
    );
    process.exitCode = 1;
  }
}
