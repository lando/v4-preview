import { expect, test } from "bun:test";
import { mergeLandofiles } from "@lando/sdk/landofile";
import { Effect } from "effect";
import { mapping } from "../src/recipe-layer-choices.ts";
import { document, documentSet, fakeDecomposers } from "./fixtures/fake-decomposers.ts";
import { makeTestTranslator } from "./fixtures/test-ports.ts";

test("keeps the preceding recipe database option when a custom-image service switches to an unoffered type", async () => {
  const fake = fakeDecomposers();
  const translator = makeTestTranslator({ decomposers: fake.decomposers });
  const result = await Effect.runPromise(
    translator.translate(
      documentSet([
        document(
          ".lando.yml",
          "name: app\nrecipe: lamp\nservices: {database: {overrides: {image: 'my/mysql:1'}}}\n",
        ),
        {
          ...document(".lando.local.yml", "services: {database: {type: postgres}}\n"),
          layerId: "local",
        },
      ]),
    ),
  );
  expect(mergeLandofiles(result.outputs.map(({ fragment }) => mapping(fragment)))).toHaveProperty(
    "recipe.options.database",
    "mysql:8.0",
  );
});
