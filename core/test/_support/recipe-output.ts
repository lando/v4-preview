import { expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plugin } from "@lando/lando4";
import { parseLandofile } from "@lando/landofile/parser";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { loadLandofileLayers } from "@lando/landofile/service";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { BUNDLED_RECIPES } from "@lando/scaffold/bundled-recipes";
import { isPlainRecord } from "@lando/sdk/landofile";
import { renderRecipeSnapshot, selectRecipeVariants } from "@lando/sdk/recipes";
import type { RecipeDecomposeResult, RecipeOptionValue, RecipeSnapshot } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { lookupRecipeDecomposer } from "../../src/recipes/builtin/decomposers.ts";
import { previewRecipeLandofile } from "../../src/recipes/init-pipeline.ts";

export const bundledManifest = (recipeId: string) => {
  const recipe = BUNDLED_RECIPES.find(({ id }) => id === recipeId);
  if (recipe === undefined) throw new Error(`Missing bundled recipe ${recipeId}`);
  return recipe.manifest;
};

export const decomposeBuiltinRecipe = (
  recipeId: string,
  options: Readonly<Record<string, RecipeOptionValue>> = {},
): RecipeDecomposeResult => {
  const factory = lookupRecipeDecomposer(recipeId);
  if (factory === undefined) throw new Error(`Missing decomposer ${recipeId}`);
  const decomposer = factory({ redactor: createStandaloneRedactor("secrets") });
  return Effect.runSync(
    decomposer.decompose({
      producer: decomposer.producer,
      options: { ...bundledManifest(recipeId).snapshot?.defaults, ...options },
      secrets: {},
    }),
  );
};

export const previewBuiltinRecipe = async (
  recipeId: string,
  appName: string,
  answers: Readonly<Record<string, unknown>> = {},
) => {
  const manifest = bundledManifest(recipeId);
  const decomposer = lookupRecipeDecomposer(recipeId);
  const loader = plugin.configTranslators?.get("lando4");
  if (decomposer === undefined || loader === undefined) throw new Error("Missing recipe encoder/decomposer");
  return Effect.runPromise(
    previewRecipeLandofile({
      manifest,
      decomposer,
      appName,
      answers: { ...manifest.snapshot?.defaults, ...answers },
      encoder: await loader(),
    }),
  );
};

export const loadBuiltinRecipe = async (
  id: string,
  answers: Readonly<Record<string, unknown>> = {},
  appRoot = "/tmp/bundled-recipe-behavior",
) => {
  const file = `${appRoot}/.lando.yml`;
  const preview = await previewBuiltinRecipe(id, "catalog-test", answers);
  return Effect.runPromise(
    parseLandofile({ file, cwd: appRoot, content: preview.text }).pipe(
      Effect.flatMap((value) => loadAuthoredDocuments([{ file, value }], { file, appRoot })),
    ),
  );
};

export const expectResolvedSnapshot = async (
  snapshot: RecipeSnapshot,
  options: Record<string, RecipeOptionValue>,
  result: RecipeDecomposeResult,
) => {
  const appRoot = `/tmp/recipe-${snapshot.identity.recipeId}`;
  const file = `${appRoot}/.lando.yml`;
  const load = async (config: Record<string, unknown>) =>
    (
      await Effect.runPromise(
        loadAuthoredDocuments([{ file, value: { name: "example", ...config } }], { appRoot, file }),
      )
    ).document;
  if (!isPlainRecord(result.fragment)) throw new TypeError("Expected a recipe mapping");
  const { recipe, ...authoring } = result.fragment;
  const rendered = Result.getOrThrow(renderRecipeSnapshot(snapshot, options));
  expect<unknown>(authoring).toEqual(rendered);
  const answers = { ...snapshot.defaults, ...options };
  const selected = Result.getOrThrow(selectRecipeVariants(rendered, answers));
  const expected = await load({ ...selected, recipe: { ...result.provenance, options: answers } });
  expect(await load({ ...authoring, recipe })).toEqual(expected);
};

export const loadWithLocalRecipe = async (id: string, answers: Record<string, unknown>, local: string) => {
  const root = await mkdtemp(join(tmpdir(), "recipe-local-"));
  try {
    const file = join(root, ".lando.yml");
    await writeFile(file, (await previewBuiltinRecipe(id, "local", answers)).text);
    await writeFile(join(root, ".lando.local.yml"), local);
    return (await Effect.runPromise(loadLandofileLayers(root, file))).document;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
