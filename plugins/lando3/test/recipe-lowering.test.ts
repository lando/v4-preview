import { expect, test } from "bun:test";
import {
  isPlainRecord,
  mergeLandofiles,
  parseLegacyLandofile,
  readLandofileFragment,
} from "@lando/sdk/landofile";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect } from "effect";
import type { Lando3SourceLayer } from "../src/contract.ts";
import { foldToTargetLayers, legacyPrefixViews } from "../src/effective-views.ts";
import { toMergedValue } from "../src/legacy-merge.ts";
import { lowerRecipeViews } from "../src/recipe-lowering.ts";
import { document, documentSet, fakeDecomposers } from "./fixtures/fake-decomposers.ts";
import { serviceFacts } from "./fixtures/service-facts.ts";
import { makeTestTranslator } from "./fixtures/test-ports.ts";

const views = async (entries: ReadonlyArray<readonly [Lando3SourceLayer, string]>) => {
  const sources = await Promise.all(
    entries.map(async ([layer, content]) => {
      const file = `.lando.${layer}.yml`;
      const sourceId = document(file, content).sourceId;
      const parsed = await Effect.runPromise(parseLegacyLandofile({ mode: "legacy", file, content }));
      return { sourceId, layer, file, value: toMergedValue({ document: parsed, sourceId, layer }) };
    }),
  );
  return foldToTargetLayers(legacyPrefixViews(sources));
};

test.each([
  { authored: "", environment: undefined },
  {
    authored: "services: {appserver: {overrides: {environment: {FOO: from-base}}}}\n",
    environment: { FOO: "from-base" },
  },
])(
  "keeps an established local image above the converted base with environment $environment",
  async ({ authored, environment }) => {
    const fake = fakeDecomposers(false, false, { image: "php:8.2" });
    const translator = makeTestTranslator({ decomposers: fake.decomposers });
    const base = { ...document(".lando.base.yml", `recipe: lamp\n${authored}`), layerId: "base" as const };
    const file = ".lando.local.yml";
    const content = "services: {appserver: {image: 'php:8.3'}}\n";
    const local = { ...document(file, content), layerId: "local" as const };
    const overlay = await Effect.runPromise(readLandofileFragment({ file, content, cwd: "." }));

    const { outputs } = await Effect.runPromise(translator.translate(documentSet([base, local])));

    expect(outputs.map(({ targetLayer }) => targetLayer)).toEqual(["base"]);
    expect(outputs[0]?.fragment).toHaveProperty("services.appserver.image", "php:8.2");
    const merged = mergeLandofiles([
      ...outputs.map(({ fragment }) => fragment).filter(isPlainRecord),
      overlay,
    ]);
    expect(merged).toHaveProperty("services.appserver.image", "php:8.3");
    if (environment === undefined) {
      expect(merged).not.toHaveProperty("services.appserver.environment");
    } else {
      expect(merged).toHaveProperty("services.appserver.environment", environment);
    }
  },
);

test("decomposes changed options with provenance and only redactor ports", async () => {
  // Given two distinct effective option views.
  const fake = fakeDecomposers();
  const redactor = createRedactor("secrets");
  const folded = await views([
    ["dist", "recipe: wordpress\nconfig: {redis: true}\n"],
    ["local", "config: {redis: false}\n"],
  ]);
  // When lowering without any host IO ports.
  const result = await Effect.runPromise(lowerRecipeViews({ ...fake, redactor, serviceFacts }, folded));
  // Then only the pure decomposer ran, once per option set.
  expect(result.decomposeCalls).toBe(2);
  expect(fake.calls.map(({ secrets }) => secrets)).toEqual([{}, {}]);
  expect(fake.receivedPorts).toEqual([{ redactor }, { redactor }]);
  expect(fake.methods).toEqual(["decompose", "decompose"]);
  expect(result.prefixes.map(({ fragment }) => fragment.recipe)).toEqual(
    fake.results.map(({ provenance }) => provenance),
  );
  expect(result.diagnostics.filter(({ kind }) => kind === "generated")).toHaveLength(2);
});

test("does not decompose a name-only later layer", async () => {
  const fake = fakeDecomposers();
  const folded = await views([
    ["dist", "recipe: wordpress\n"],
    ["local", "name: other\n"],
  ]);
  const result = await Effect.runPromise(
    lowerRecipeViews({ ...fake, redactor: createRedactor("secrets"), serviceFacts }, folded),
  );
  expect(result.decomposeCalls).toBe(1);
  expect(fake.calls).toHaveLength(1);
});

test.each([
  ["recipe: pantheon\n", "hoster"],
  ["recipe: lamp\nconfig: {php: null}\n", "invalid-option"],
])("fails closed for %s", async (content, reason) => {
  const folded = await views([["dist", content]]);
  const result = await Effect.runPromise(
    Effect.result(
      lowerRecipeViews({ ...fakeDecomposers(), redactor: createRedactor("secrets"), serviceFacts }, folded),
    ),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure")
    expect(result.failure.cause).toMatchObject({
      _tag: "Lando3UnsupportedRecipeError",
      reason,
      sourceLayer: "dist",
    });
});
