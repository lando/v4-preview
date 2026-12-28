import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plugin } from "@lando/lando4";
import { parseLandofile } from "@lando/landofile/parser";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import {
  evaluateTemplateEither,
  expressionScopeMembers,
  parseExpressionEither,
} from "@lando/sdk/expressions";
import { isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import {
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
  type PromptAnswer,
  type RecipeOptionValue,
  type RecipePrompt,
} from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { BUNDLED_RECIPE_SOURCES } from "../../src/recipes/builtin/source-catalog.ts";
import { resolveBundledRecipeSource } from "../../src/recipes/bundled-resolution.ts";
import { compileResolvedRecipe } from "../../src/recipes/compiled-source.ts";
import { prepareRecipeInit } from "../../src/recipes/prepared-init.ts";
import { evaluatePromptConstraints, excludedAnswerMessage } from "../../src/recipes/prompts/constraints.ts";
import { resolveRecipeSource } from "../../src/recipes/resolved-source.ts";
import type { ResolvedRecipeSource } from "../../src/recipes/resolved-source-types.ts";
import { resolveRecipeRef } from "../../src/recipes/source.ts";
import { recipeTsConsent } from "../../src/recipes/ts-consent.ts";

const isConstrainedOut = (
  options: Readonly<Record<string, RecipeOptionValue>>,
  prompts: readonly RecipePrompt[],
): boolean => {
  const promptNames = new Set(prompts.map(({ name }) => name));
  const resolved: Record<string, PromptAnswer> = Object.fromEntries(
    Object.entries(options).filter(([name]) => !promptNames.has(name)),
  );
  for (const prompt of prompts) {
    const evaluated = evaluatePromptConstraints(prompt, resolved);
    if (evaluated.kind !== "ok") return true;
    const value = options[prompt.name];
    if (value === undefined) continue;
    if (excludedAnswerMessage(value, evaluated.excluded) !== undefined) return true;
    resolved[prompt.name] = value;
  }
  return false;
};

const check = async (resolution: ResolvedRecipeSource, root: string) => {
  const compiled = await Effect.runPromise(compileResolvedRecipe(resolution));
  const { defaults, optionTypes } = compiled.snapshot;
  const appRoot = join(root, "project");
  const file = join(appRoot, ".lando.yml");
  const loader = plugin.configTranslators?.get("lando4");
  if (!loader) throw new Error("Expected lando4 encoder");
  const encoder = await loader();
  const init = async (answers: Record<string, RecipeOptionValue>) => {
    const result = await Effect.runPromise(
      prepareRecipeInit({ compiled, appRoot, appName: "project", answers, encoder }),
    );
    if (result.status !== "ready") throw new Error(`Missing ${result.missing.join(",")}`);
    const output = result.outputs.find(({ destination }) => destination === ".lando.yml");
    if (!output) throw new Error("Missing Landofile");
    return Effect.runPromise(
      parseLandofile({ file, cwd: appRoot, content: new TextDecoder().decode(output.content) }),
    );
  };
  const load = async (value: unknown) =>
    (await Effect.runPromise(loadAuthoredDocuments([{ file, value }], { appRoot, file }))).document;
  const selectors = new Set<string>();
  const layers = resolution.configLayers.map(({ value }) => {
    const when =
      value.when === undefined
        ? undefined
        : Result.getOrThrow(parseExpressionEither(value.when, { filePath: file }));
    if (when) for (const name of expressionScopeMembers(when, "recipe").members) selectors.add(name);
    const config = Schema.encodeSync(LandofileAuthoringFragmentNative)(
      Schema.decodeUnknownSync(LandofileAuthoringFragment)(value.config),
    );
    if (!isPlainRecord(config)) throw new Error("Expected an authored layer");
    return { when, config };
  });
  let assignments: Record<string, RecipeOptionValue>[] = [{ ...defaults }];
  for (const key of selectors) {
    const type = optionTypes[key];
    const domain = type?.kind === "boolean" ? [true, false] : type?.kind === "enum" ? type.values : undefined;
    if (!domain) throw new Error(`Missing structural domain for ${key}`);
    assignments = assignments.flatMap((row) => domain.map((answer) => ({ ...row, [key]: answer })));
  }
  const original = await init({ ...defaults });
  if (!isPlainRecord(original.recipe)) throw new Error("Missing recipe provenance");
  for (const options of assignments) {
    const recipe = { ...original.recipe, options };
    const selected = layers.filter(
      ({ when }) => !when || Result.getOrThrow(evaluateTemplateEither(when, { recipe: options })) === true,
    );
    const expected = await load({
      ...mergeLandofiles(selected.map((layer) => layer.config)),
      name: "project",
      recipe,
    });
    const edited = await load({ ...original, recipe });
    expect(edited, JSON.stringify(options)).toEqual(expected);
    if (isConstrainedOut(options, compiled.manifest.prompts ?? [])) {
      await expect(init(options)).rejects.toMatchObject({
        _tag: "RecipeInitBlockedError",
        stage: "validate",
      });
    } else {
      expect(await load(await init(options)), JSON.stringify(options)).toEqual(edited);
    }
  }
  return original;
};

test.each([...BUNDLED_RECIPE_SOURCES.keys()])(
  "%s: editing every structural answer equals fresh init and ordered source layers",
  async (id) => {
    const root = await mkdtemp(join(tmpdir(), "recipe-live-"));
    try {
      const resolution = await Effect.runPromise(resolveBundledRecipeSource(BUNDLED_RECIPE_SOURCES, id));
      const file = await check(resolution, root);
      expect(file.variants ?? []).toEqual(
        resolution.configLayers.flatMap(({ value }) =>
          value.when === undefined ? [] : [expect.objectContaining({ when: value.when })],
        ),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);

test("extends: split a child base around scalar, keyed-list, dependency and directive conflicts", async () => {
  const root = await mkdtemp(join(tmpdir(), "recipe-live-"));
  try {
    await Bun.write(
      join(root, "parent/recipe.yml"),
      `id: parent
title: Parent
description: Parent
version: 1.0.0
options:
  parent:
    type:
      kind: boolean
    default: false
config:
  services:
    db:
      type: redis
    cache:
      type: redis
    web:
      image: alpine:3.19
      environment:
        OLD: keep
      endpoints: [ui=http:80, metrics=tcp:9000]
variants:
  - when: "{{ recipe.parent }}"
    config:
      services:
        web:
          image: alpine:3.20
          depends_on: [db]
          environment:
            PARENT: set
          endpoints: [ui=http:8080, admin=http:8888]
          labels:
            from: parent
`,
    );
    await Bun.write(
      join(root, "child/recipe.ts"),
      `
    import { override, reset } from "@lando/sdk/landofile";
    export default {
      id: "child",
      title: "Child",
      description: "Child",
      version: "1.0.0",
      extends: "../parent",
      options: { child: { type: { kind: "boolean" }, default: true } },
      config: {
        lando: "^4",
        services: {
          web: {
            image: "alpine:3.21",
            command: "sleep infinity",
            depends_on: { db: { condition: "service_started" }, cache: { condition: "service_started" } },
            environment: override({ CHILD: "set" }),
            endpoints: ["ui=http:8081"],
            labels: reset(),
          },
        },
      },
      variants: [
        {
          when: "{{recipe.child}}",
          config: {
            services: {
              web: {
                environment: { PARENT: "child" },
                endpoints: ["ui=http:8082"],
              },
            },
          },
        },
      ],
    };`,
    );
    const consent = { recipeTsConsent: recipeTsConsent.granted };
    const resolution = await Effect.runPromise(
      resolveRecipeRef("./child", { cwd: root, ...consent }).pipe(
        Effect.flatMap((ref) => resolveRecipeSource(ref, consent)),
      ),
    );
    const original = await check(resolution, root);
    expect(original).toMatchObject({
      lando: "^4",
      services: { web: { image: "alpine:3.19", command: "sleep infinity" } },
    });
    expect(original.variants).toMatchObject([
      { when: "{{ recipe.parent }}" },
      { config: { services: { web: { image: "alpine:3.21" } } } },
      { when: "{{recipe.child}}" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
