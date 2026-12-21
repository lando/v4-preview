import { dirname, join, resolve } from "node:path";
import { RECIPE_FIXTURE_FILE_NAME } from "../core/src/docs/guide-compiler/fixtures.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

export const discoverRecipeFixtureSpecs = async (root = REPO_ROOT): Promise<ReadonlyArray<string>> =>
  [
    ...new Bun.Glob(`docs/guides/**/fixtures/**/${RECIPE_FIXTURE_FILE_NAME}`).scanSync({
      cwd: root,
      dot: true,
    }),
  ]
    .map((path) => path.replaceAll("\\", "/"))
    .sort((a, b) => a.localeCompare(b));

export const recipeFixtureLandofilePath = (specPath: string): string =>
  join(dirname(specPath), ".lando.yml").replaceAll("\\", "/");
