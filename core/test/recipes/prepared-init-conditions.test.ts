import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plugin } from "@lando/lando4";
import { loadLandofileLayers } from "@lando/landofile/service";
import { Effect } from "effect";
import { prepareRecipeInit } from "../../src/recipes/prepared-init.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { runRecipeInitPipeline } from "../_support/recipe-pipeline.ts";
import { compileTestSource, testSource } from "./fixtures/prepared-source.ts";

test.each(["false", false])(
  "preserves typed condition value %j through selection and execution",
  async (value) => {
    const root = await mkdtemp(join(tmpdir(), "prepared-conditions-"));
    try {
      const compiled = await compileTestSource(
        {
          ...testSource,
          options: { value: { type: { kind: "enum", values: ["false", false] } } },
          variants: [
            { when: '{{ eq(recipe.value, "false") }}', config: { "x-selected": "string" } },
            { when: "{{ eq(recipe.value, false) }}", config: { "x-selected": "boolean" } },
          ],
          messages: [
            { text: "string", when: 'eq(options.value, "false")' },
            { text: "boolean", when: "eq(options.value, false)" },
          ],
        },
        root,
      );
      const loader = plugin.configTranslators?.get("lando4");
      if (loader === undefined) throw new Error("Missing test encoder");
      const prepared = await Effect.runPromise(
        prepareRecipeInit({
          compiled,
          appRoot: join(root, "app"),
          appName: "test",
          answers: { value },
          encoder: await loader(),
        }),
      );
      if (prepared.status !== "ready") throw new Error("Unexpected missing answers");
      const selected = typeof value === "string" ? "string" : "boolean";
      expect(prepared.source).toMatchObject({ "x-selected": selected });
      expect(prepared.messages).toEqual([selected]);
      await Effect.runPromise(
        runRecipeInitPipeline({
          prepared,
          journalRoot: () => join(root, "journals"),
          privateFileAccess: ownerOnlyFileAccess,
        }),
      );
      const { document } = await Effect.runPromise(
        loadLandofileLayers(prepared.appRoot, join(prepared.appRoot, ".lando.yml")),
      );
      expect(document).toMatchObject({ recipe: { options: { value } }, "x-selected": selected });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a dynamically non-boolean variant fails preparation before any output is written", async () => {
  const root = await mkdtemp(join(tmpdir(), "prepared-conditions-"));
  try {
    const compiled = await compileTestSource(
      {
        ...testSource,
        options: { flag: { type: { kind: "enum", values: [true, "yes"] }, default: "yes" } },
        variants: [{ when: "{{ recipe.flag }}", config: {} }],
      },
      root,
    );
    const loader = plugin.configTranslators?.get("lando4");
    if (!loader) throw new Error("Missing test encoder");
    const result = await Effect.runPromise(
      Effect.result(
        prepareRecipeInit({
          compiled,
          appRoot: join(root, "app"),
          appName: "test",
          answers: {},
          encoder: await loader(),
        }),
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { stage: "validate", message: "variants[0].when must resolve to a boolean." },
    });
    expect(await readdir(root)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
