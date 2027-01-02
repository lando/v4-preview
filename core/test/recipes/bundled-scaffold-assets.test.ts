import { expect, test } from "bun:test";
import { ELEVENTY_PACKAGE_JSON_TEMPLATE } from "../../src/recipes/builtin/eleventy/scaffold.ts";
import { HUGO_SCAFFOLD } from "../../src/recipes/builtin/hugo/scaffold.ts";

import { MEAN_PACKAGE_JSON_TEMPLATE, MEAN_SERVER_JS } from "../../src/recipes/builtin/mean/scaffold.ts";
import {
  NODE_POSTGRES_PACKAGE_JSON_TEMPLATE,
  NODE_POSTGRES_SERVER_JS,
} from "../../src/recipes/builtin/node-postgres/scaffold.ts";
import { RAILS_GEMFILE } from "../../src/recipes/builtin/rails/scaffold.ts";
import { bundledRecipeContentSource } from "../../src/recipes/builtin/scaffold-assets.ts";
import { renderRecipeTemplate } from "../_support/render-recipe-template.ts";

const APP_NAME = "parity-app";
const ASSETS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  eleventy: { "package.json": ELEVENTY_PACKAGE_JSON_TEMPLATE },
  hugo: HUGO_SCAFFOLD,
  mean: { "package.json": MEAN_PACKAGE_JSON_TEMPLATE, "server.js": MEAN_SERVER_JS },
  "node-postgres": {
    "package.json": NODE_POSTGRES_PACKAGE_JSON_TEMPLATE,
    "server.js": NODE_POSTGRES_SERVER_JS,
  },
  rails: { Gemfile: RAILS_GEMFILE },
};

test.each(["eleventy", "hugo", "mean", "node-postgres", "rails"])(
  "bundled content source reproduces the %s neutral scaffold bytes",
  async (recipeId) => {
    // Given
    const assets = ASSETS[recipeId];
    if (assets === undefined) throw new Error(`Missing scaffold fixtures for ${recipeId}`);
    const source = bundledRecipeContentSource(recipeId);
    const auxiliary = Object.entries(assets);

    // When / Then
    expect(auxiliary.length).toBeGreaterThan(0);
    for (const [dest, expected] of auxiliary) {
      const raw = await source({ src: `templates/${dest}`, dest });
      if (raw === undefined) throw new Error(`Bundled source has no bytes for ${recipeId}/${dest}`);
      expect(raw).toBe(expected);
      if (expected.includes("{{ app.name }}"))
        expect(await renderRecipeTemplate(raw, APP_NAME)).toBe(
          expected.replaceAll("{{ app.name }}", APP_NAME),
        );
    }
  },
);

test.each([
  ["mean", MEAN_PACKAGE_JSON_TEMPLATE],
  ["node-postgres", NODE_POSTGRES_PACKAGE_JSON_TEMPLATE],
] as const)("the %s recipe renders the starter package with the app name", async (id, template) => {
  const asset = new URL(`../../../templates/${id}/files/package.json.tmpl`, import.meta.url);
  const authored = await Bun.file(asset).text();
  const rendered = await renderRecipeTemplate(template, APP_NAME);
  expect(JSON.parse(rendered).name).toBe(APP_NAME);
  expect(rendered).toBe(authored.replace("{{ json(instance) }}", JSON.stringify(APP_NAME)));
});

test("the Hugo template and recipe share the archetype and common layouts", async () => {
  for (const path of [
    "archetypes/default.md",
    "layouts/baseof.html",
    "layouts/list.html",
    "layouts/single.html",
  ] as const) {
    const asset = new URL(`../../../templates/hugo/files/${path}`, import.meta.url);
    expect(await Bun.file(asset).bytes(), path).toEqual(new TextEncoder().encode(HUGO_SCAFFOLD[path]));
  }
});

test("the Rails template and recipe share Gemfile bytes", async () => {
  const asset = new URL("../../../templates/rails/files/Gemfile", import.meta.url);
  expect(await Bun.file(asset).bytes()).toEqual(new TextEncoder().encode(RAILS_GEMFILE));
});

test("bundled content source declines a recipe it does not carry", async () => {
  // Given
  const source = bundledRecipeContentSource("lamp");

  // When
  const content = await source({ src: "templates/anything", dest: "anything" });

  // Then
  expect(content).toBeUndefined();
});
