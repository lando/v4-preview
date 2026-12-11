import { tmpdir } from "node:os";
import { resolve } from "node:path";

const root = resolve(tmpdir(), "lando-source-link-contract");
const path = (name: string): string => resolve(root, name);
export const sourceLinkInventoryFixture = {
  repoRoot: root,
  base: "/v4-preview/",
  site: "https://docs.example.test",
  pages: new Map([
    [path("docs/guides/services/example.mdx"), "guides/services/example"],
    [path("docs/guides/services/php.mdx"), "guides/services/php"],
    [path("docs/guides/services/fixtures.mdx"), "guides/services/fixtures"],
    [path("docs/guides/services/café.mdx"), "guides/services/café"],
    [path("docs/guides/tooling/input.mdx"), "custom/input"],
    [path("recipes/lamp/README.mdx"), "recipes/lamp"],
    [path("recipes/lemp/README.mdx"), "recipes/lemp"],
    [path("recipes/drupal/README.mdx"), "recipes/drupal"],
    [path("recipes/drupal-contrib/README.mdx"), "recipes/drupal-contrib"],
  ]),
  files: new Set([path("core/src/index.ts")]),
  directories: new Set([path("core/src"), path("docs/guides/fixtures"), path("recipes/lamp")]),
  schemas: new Map([[path("dist/schemas/example.json"), "schemas/example.json"]]),
};
export interface SourceLinkContractCase {
  readonly name: string;
  readonly base?: string;
  readonly site?: string;
  readonly url: string;
  readonly rendered: string;
  readonly diagnostic?: "guide.link.source-path" | "guide.link.target";
  readonly replacement?: string;
}
export const sourceLinkContractCases: readonly SourceLinkContractCase[] = [
  {
    name: "source filename with trailing slash",
    url: "./php.mdx/",
    rendered: "/v4-preview/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "source filename with trailing dot directory",
    url: "./php.mdx/.",
    rendered: "/v4-preview/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "configured HTTP alias",
    url: "http://docs.example.test/v4-preview/guides/services/php/",
    rendered: "http://docs.example.test/v4-preview/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "configured HTTP standard port alias",
    url: "http://docs.example.test:80/v4-preview/guides/services/php/",
    rendered: "http://docs.example.test:80/v4-preview/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "configured HTTPS standard port alias",
    url: "https://docs.example.test:443/v4-preview/guides/services/php/",
    rendered: "https://docs.example.test:443/v4-preview/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "configured cross-protocol port alias",
    url: "http://docs.example.test:443/v4-preview/guides/services/php/",
    rendered: "http://docs.example.test:443/v4-preview/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "configured HTTPS port 80 alias",
    url: "https://docs.example.test:80/v4-preview/guides/services/php/",
    rendered: "https://docs.example.test:80/v4-preview/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "configured nondefault port alias",
    site: "https://docs.example.test:8443",
    url: "http://docs.example.test:8443/v4-preview/guides/services/php/",
    rendered: "http://docs.example.test:8443/v4-preview/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "external nondefault port",
    url: "https://docs.example.test:8443/v4-preview/guides/services/php/",
    rendered: "https://docs.example.test:8443/v4-preview/guides/services/php/",
  },

  { name: "root deployment source", base: "/", url: "./php.mdx", rendered: "/guides/services/php/" },
  {
    name: "root deployment route",
    base: "/",
    url: "/guides/services/php/",
    rendered: "/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "nested deployment source",
    base: "/nested/docs/",
    url: "./php.mdx",
    rendered: "/nested/docs/guides/services/php/",
  },
  {
    name: "nested deployment route",
    base: "/nested/docs/",
    url: "/nested/docs/guides/services/php/",
    rendered: "/nested/docs/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },

  { name: "relative source", url: "./php.mdx", rendered: "/v4-preview/guides/services/php/" },
  { name: "bare source filename", url: "php.mdx", rendered: "/v4-preview/guides/services/php/" },
  {
    name: "source query and fragment",
    url: "./php.mdx?tab=all#configure",
    rendered: "/v4-preview/guides/services/php/?tab=all#configure",
  },
  { name: "source with authored slug", url: "../tooling/input.mdx", rendered: "/v4-preview/custom/input/" },
  { name: "encoded source", url: "./caf%C3%A9.mdx", rendered: "/v4-preview/guides/services/caf%C3%A9/" },
  {
    name: "browser-relative directory",
    url: "../php/?tab=all#configure",
    rendered: "../php/?tab=all#configure",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx?tab=all#configure",
  },
  {
    name: "root route",
    url: "/guides/services/php/",
    rendered: "/v4-preview/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "base-prefixed route",
    url: "/v4-preview/guides/services/php/",
    rendered: "/v4-preview/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "same-site URL",
    url: "https://docs.example.test/v4-preview/guides/services/php/#configure",
    rendered: "https://docs.example.test/v4-preview/guides/services/php/#configure",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx#configure",
  },
  {
    name: "same-site protocol-relative URL",
    url: "//docs.example.test/v4-preview/guides/services/php/",
    rendered: "//docs.example.test/v4-preview/guides/services/php/",
    diagnostic: "guide.link.source-path",
    replacement: "./php.mdx",
  },
  {
    name: "authored route",
    url: "/custom/input/#flags",
    rendered: "/v4-preview/custom/input/#flags",
    diagnostic: "guide.link.source-path",
    replacement: "../tooling/input.mdx#flags",
  },
  {
    name: "encoded route",
    url: "/v4-preview/guides/services/caf%C3%A9/",
    rendered: "/v4-preview/guides/services/caf%C3%A9/",
    diagnostic: "guide.link.source-path",
    replacement: "./caf%C3%A9.mdx",
  },
  {
    name: "missing source",
    url: "./missing.mdx",
    rendered: "./missing.mdx",
    diagnostic: "guide.link.target",
  },
  { name: "unknown route stays visible to build checks", url: "./php/", rendered: "./php/" },
  { name: "unknown root route", url: "/missing/", rendered: "/missing/" },
  {
    name: "source file",
    url: "../../../core/src/index.ts#L1",
    rendered: "https://github.com/lando/v4-preview/blob/main/core/src/index.ts#L1",
  },
  {
    name: "source folder",
    url: "../../../core/src/",
    rendered: "https://github.com/lando/v4-preview/tree/main/core/src",
  },
  {
    name: "source folder also spells a guide browser route",
    url: "../fixtures/",
    rendered: "https://github.com/lando/v4-preview/tree/main/docs/guides/fixtures",
  },
  {
    name: "recipe source folder",
    url: "../../../recipes/lamp/",
    rendered: "https://github.com/lando/v4-preview/tree/main/recipes/lamp",
  },
  { name: "LAMP README", url: "../../../recipes/lamp/README.mdx", rendered: "/v4-preview/recipes/lamp/" },
  { name: "LEMP README", url: "../../../recipes/lemp/README.mdx", rendered: "/v4-preview/recipes/lemp/" },
  {
    name: "Drupal README",
    url: "../../../recipes/drupal/README.mdx",
    rendered: "/v4-preview/recipes/drupal/",
  },
  {
    name: "Drupal contrib README",
    url: "../../../recipes/drupal-contrib/README.mdx",
    rendered: "/v4-preview/recipes/drupal-contrib/",
  },
  {
    name: "recipe route",
    url: "/recipes/lamp/",
    rendered: "/v4-preview/recipes/lamp/",
    diagnostic: "guide.link.source-path",
    replacement: "../../../recipes/lamp/README.mdx",
  },
  {
    name: "missing recipe README",
    url: "../../../recipes/missing/README.mdx",
    rendered: "../../../recipes/missing/README.mdx",
    diagnostic: "guide.link.target",
  },
  {
    name: "schema asset",
    url: "../../../dist/schemas/example.json",
    rendered: "/v4-preview/schemas/example.json",
  },
  {
    name: "external URL",
    url: "https://elsewhere.test/v4-preview/guides/services/php/",
    rendered: "https://elsewhere.test/v4-preview/guides/services/php/",
  },
  { name: "local fragment", url: "#configure", rendered: "#configure" },
  { name: "local query", url: "?tab=all", rendered: "?tab=all" },
  { name: "malformed escape", url: "./bad%ZZ.mdx", rendered: "./bad%ZZ.mdx" },
  { name: "backslash escape", url: "../%5Cphp/", rendered: "../%5Cphp/" },
];
