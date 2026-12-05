import type { RecipeFile } from "@lando/sdk/schema";
import { CRAFT_PHP_INI, CRAFT_PHP_INI_PATH } from "./craft/php-config.ts";
import { DRUPAL_CMS_PHP_INI, DRUPAL_CMS_PHP_INI_PATH } from "./drupal-cms/php-config.ts";
import { ELEVENTY_PACKAGE_JSON_TEMPLATE } from "./eleventy/scaffold.ts";
import { HUGO_SCAFFOLD } from "./hugo/scaffold.ts";
import { MEAN_PACKAGE_JSON_TEMPLATE, MEAN_SERVER_JS } from "./mean/scaffold.ts";
import { NODE_POSTGRES_PACKAGE_JSON_TEMPLATE, NODE_POSTGRES_SERVER_JS } from "./node-postgres/scaffold.ts";
import { RAILS_GEMFILE } from "./rails/scaffold.ts";

/**
 * Auxiliary scaffold bytes the bundled recipes carry in memory, keyed by recipe
 * id and then by manifest destination.
 *
 * The manifest `src` of a bundled entry is a label, not a path, so destination
 * is the only stable key. These are the unrendered source bytes: the digests
 * published in each recipe snapshot hash exactly these values.
 */
const BUNDLED_SCAFFOLD_ASSETS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ["craft", new Map([[CRAFT_PHP_INI_PATH, CRAFT_PHP_INI]])],
  ["drupal-cms", new Map([[DRUPAL_CMS_PHP_INI_PATH, DRUPAL_CMS_PHP_INI]])],
  ["eleventy", new Map([["package.json", ELEVENTY_PACKAGE_JSON_TEMPLATE]])],
  ["hugo", new Map(Object.entries(HUGO_SCAFFOLD))],
  [
    "mean",
    new Map([
      ["package.json", MEAN_PACKAGE_JSON_TEMPLATE],
      ["server.js", MEAN_SERVER_JS],
    ]),
  ],
  [
    "node-postgres",
    new Map([
      ["package.json", NODE_POSTGRES_PACKAGE_JSON_TEMPLATE],
      ["server.js", NODE_POSTGRES_SERVER_JS],
    ]),
  ],
  ["rails", new Map([["Gemfile", RAILS_GEMFILE]])],
]);

/** A content source over the bundled assets of one recipe. */
export const bundledRecipeContentSource =
  (recipeId: string) =>
  (file: RecipeFile): Promise<string | undefined> =>
    Promise.resolve(BUNDLED_SCAFFOLD_ASSETS.get(recipeId)?.get(file.dest));
