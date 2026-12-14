import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { VFile } from "vfile";
import {
  sourceLinkContractCases,
  sourceLinkInventoryFixture,
} from "../../test/fixtures/docs-source-links.ts";

import {
  type SourceLinkInventory,
  createSourceLinkInventory,
  describeSourceLink,
  docsPageId,
  publishSchemaAssets,
  resolveSourceLink,
} from "../src/lib/source-links.ts";
import { remarkSourceLinks } from "../src/plugins/remark-source-links.ts";

const root = resolve(tmpdir(), "lando-source-link-unit");
const path = (value: string): string => resolve(root, value);
const inventory: SourceLinkInventory = {
  repoRoot: root,
  base: "/v4-preview/",
  pages: new Map([
    [path("docs/embedding.md"), "embedding"],
    [path("docs/guides/library/embedding-runtime.mdx"), "guides/library/embedding-runtime"],
    [path("docs/guides/setup/provider-selection.mdx"), "guides/setup/provider-selection"],
    [path("recipes/lamp/README.mdx"), "recipes/lamp"],
    [path("docs/index.md"), "index"],
  ]),
  files: new Set([path("core/src/index.ts"), path("docs/guides/INDEX.md")]),
  directories: new Set([path("core/src")]),
  schemas: new Map([[path("dist/schemas/global-config.json"), "schemas/global-config.json"]]),
};
const from = (url: string, source = "docs/embedding.md", data = inventory): string =>
  resolveSourceLink(url, path(source), data);

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("source links", () => {
  test.each(sourceLinkContractCases)("shared contract: $name", (example) => {
    const inventory = {
      ...sourceLinkInventoryFixture,
      base: example.base ?? sourceLinkInventoryFixture.base,
      site: example.site ?? sourceLinkInventoryFixture.site,
    };
    const source = resolve(inventory.repoRoot, "docs/guides/services/example.mdx");
    expect(resolveSourceLink(example.url, source, inventory)).toBe(example.rendered);
    const tree = fromMarkdown(`[Target](${example.url})`);
    remarkSourceLinks(inventory)(tree, new VFile({ path: source }));
    expect(tree.children[0]).toMatchObject({ children: [{ type: "link", url: example.rendered }] });
  });

  test("resolves source paths rather than browser directories and preserves suffixes", () => {
    // Given a root document and nested guide, when links render, then source-relative destinations retain their query and anchor.
    expect(from("./guides/library/embedding-runtime.mdx?view=all#supply-global-config")).toBe(
      "/v4-preview/guides/library/embedding-runtime/?view=all#supply-global-config",
    );
    expect(
      from("../setup/provider-selection.mdx#what-persists", "docs/guides/library/embedding-runtime.mdx"),
    ).toBe("/v4-preview/guides/setup/provider-selection/#what-persists");
  });

  test("uses recipe routes, index routes, and the configured base once", () => {
    // Given explicit recipe and index IDs, when resolving both directions, then README and index do not leak into routes.
    expect(from("../recipes/lamp/README.mdx")).toBe("/v4-preview/recipes/lamp/");
    expect(from("../../docs/embedding.md", "recipes/lamp/README.mdx")).toBe("/v4-preview/embedding/");
    expect(from("./index.md")).toBe("/v4-preview/");
    expect(from("/embedding#entry-points")).toBe("/v4-preview/embedding/#entry-points");
    expect(from("/v4-preview/embedding/#entry-points")).toBe("/v4-preview/embedding/#entry-points");
    expect(
      from("./guides/library/embedding-runtime.mdx", "docs/embedding.md", { ...inventory, base: "/" }),
    ).toBe("/guides/library/embedding-runtime/");
  });

  test("maps only known repository sources and published schema assets", () => {
    // Given a tracked nonpage, directory, and generated schema, when linked, then each uses its real publication destination.
    expect(from("../core/src/index.ts#L1")).toBe(
      "https://github.com/lando/v4-preview/blob/main/core/src/index.ts#L1",
    );
    expect(from("../core/src/")).toBe("https://github.com/lando/v4-preview/tree/main/core/src");
    expect(from("./guides/INDEX.md")).toBe(
      "https://github.com/lando/v4-preview/blob/main/docs/guides/INDEX.md",
    );
    expect(
      from("../../../dist/schemas/global-config.json?download=1", "docs/reference/schemas/global-config.mdx"),
    ).toBe("/v4-preview/schemas/global-config.json?download=1");
  });

  test("does not disguise unknown destinations or rewrite external URLs", () => {
    // Given unsupported or missing targets, when normalizing, then validation still sees the original links.
    for (const url of [
      "https://example.com/a.md",
      "mailto:test@example.com",
      "tel:123",
      "//example.com/a",
      "#missing-anchor",
      "?tab=1",
      "/unknown/",
      "./missing.mdx",
      "../dist/private.json",
      "../../outside.md",
      "./bad%ZZ.md",
      "./%2e%2e/%2e%2e/outside.md",
    ])
      expect(from(url)).toBe(url);
    expect(resolveSourceLink("./embedding.md", resolve(root, "../outside.md"), inventory)).toBe(
      "./embedding.md",
    );
  });

  test("preserves malformed and external URLs normalized by the browser parser", () => {
    const source = resolve(sourceLinkInventoryFixture.repoRoot, "docs/guides/services/example.mdx");
    for (const url of [
      " http://[",
      "\t//[",
      "http\n://[",
      " https://elsewhere.test/v4-preview/guides/services/php/",
      "\thttps://elsewhere.test/v4-preview/guides/services/php/",
      "http\n://elsewhere.test/v4-preview/guides/services/php/",
    ]) {
      expect(describeSourceLink(url, source, sourceLinkInventoryFixture)).toEqual({ kind: "other", url });
      expect(resolveSourceLink(url, source, sourceLinkInventoryFixture)).toBe(url);
      const tree = fromMarkdown("[Target](./placeholder)");
      const paragraph = tree.children[0];
      if (paragraph?.type !== "paragraph" || paragraph.children[0]?.type !== "link")
        throw new Error("Expected a link fixture");
      paragraph.children[0].url = url;
      remarkSourceLinks(sourceLinkInventoryFixture)(tree, new VFile({ path: source }));
      expect(paragraph.children[0].url).toBe(url);
    }
  });

  test("uses Astro-compatible default IDs and authored slugs", () => {
    // Given filenames and metadata, when deriving IDs, then capitalization, nested index, and overrides match glob loading.
    expect(docsPageId("Guides/Hello World.mdx", {})).toBe("guides/hello-world");
    expect(docsPageId("guides/index.mdx", {})).toBe("guides");
    expect(docsPageId("index.md", {})).toBe("index");
    expect(docsPageId("guide.mdx", { slug: "custom/route" })).toBe("custom/route");
  });

  test("transforms Markdown links and definitions but not image or code URLs", () => {
    // Given Markdown references and inert text, when the remark plugin runs, then only navigational links change.
    const tree = fromMarkdown(
      "[Guide](./guides/library/embedding-runtime.mdx)\n\n[Again][g]\n\n[g]: ./guides/library/embedding-runtime.mdx#section\n\n![Image](./guides/library/embedding-runtime.mdx)\n\n`./guides/library/embedding-runtime.mdx`",
    );
    remarkSourceLinks(inventory)(tree, new VFile({ path: path("docs/embedding.md") }));
    const serialized = JSON.stringify(tree);
    expect(serialized).toContain('"url":"/v4-preview/guides/library/embedding-runtime/"');
    expect(serialized).toContain('"url":"/v4-preview/guides/library/embedding-runtime/#section"');
    expect(serialized).toContain('"url":"./guides/library/embedding-runtime.mdx"');
  });

  test.each(["tags: [broken", "tags: *missing", "title: one\ntitle: two"])(
    "keeps build inventory strict and omits malformed pages only for lint: %s",
    async (malformed) => {
      const directory = await realpath(await mkdtemp(resolve(tmpdir(), "lando-doc-frontmatter-")));
      temporary.push(directory);
      expect(Bun.spawnSync(["git", "init", "--quiet"], { cwd: directory }).exitCode).toBe(0);
      await mkdir(resolve(directory, "docs/guides"), { recursive: true });
      const bad = resolve(directory, "docs/guides/bad.mdx");
      const good = resolve(directory, "docs/guides/good.mdx");
      await writeFile(bad, `---\n${malformed}\n---\n`);
      await writeFile(good, "---\nslug: custom/good\n---\n");

      await expect(createSourceLinkInventory(directory, "/v4-preview/")).rejects.toThrow();
      const inventory = await createSourceLinkInventory(directory, "/v4-preview/", undefined, {
        skipInvalidFrontmatter: true,
      });
      expect([...inventory.pages]).toEqual([[good, "custom/good"]]);
      expect(resolveSourceLink("./good.mdx", bad, inventory)).toBe("/v4-preview/custom/good/");
      await expect(createSourceLinkInventory(directory, "/v4-preview/")).rejects.toThrow();
    },
  );

  test("inventories actual source files and publishes generated schema bytes without replacing editor schemas", async () => {
    // Given a miniature checkout with generated artifacts, when inventoried and published, then only real pages and assets get routes.
    const directory = await realpath(await mkdtemp(resolve(tmpdir(), "lando-doc-links-")));
    temporary.push(directory);
    const put = async (name: string, content: string): Promise<void> => {
      const target = resolve(directory, name);
      await mkdir(resolve(target, ".."), { recursive: true });
      await writeFile(target, content);
    };
    await put("docs/embedding.md", "# Embedding\n");
    await put("docs/guides/example.mdx", "---\nslug: custom/example\n---\n# Example\n");
    await put("docs/guides/INDEX.md", "# Not published\n");
    await put("recipes/lamp/README.mdx", "# Recipe\n");
    await put("templates/starter/README.mdx", "# Template\n");
    await put("templates/starter/nested/README.mdx", "# Not published\n");
    await put("output/schemas/global-config.schema.json", "editor bytes\n");
    for (const command of [
      ["git", "init", "--quiet"],
      ["git", "add", "docs", "recipes", "templates"],
    ]) {
      const result = Bun.spawnSync(command, { cwd: directory });
      expect(result.exitCode).toBe(0);
    }
    const clean = await createSourceLinkInventory(directory, "/v4-preview/");
    expect(clean.schemas.size).toBe(0);
    await put("dist/schemas/global-config.json", '{"type":"object"}\n');
    const actual = await createSourceLinkInventory(directory, "/v4-preview/");
    expect(actual.pages.get(resolve(directory, "docs/guides/example.mdx"))).toBe("custom/example");
    expect(actual.pages.has(resolve(directory, "docs/guides/INDEX.md"))).toBe(false);
    expect(actual.pages.get(resolve(directory, "recipes/lamp/README.mdx"))).toBe("recipes/lamp");
    expect(actual.pages.get(resolve(directory, "templates/starter/README.mdx"))).toBe("templates/starter");
    expect(actual.pages.has(resolve(directory, "templates/starter/nested/README.mdx"))).toBe(false);
    await publishSchemaAssets(actual, resolve(directory, "output"));
    expect(await readFile(resolve(directory, "output/schemas/global-config.json"), "utf8")).toBe(
      '{"type":"object"}\n',
    );
    expect(await readFile(resolve(directory, "output/schemas/global-config.schema.json"), "utf8")).toBe(
      "editor bytes\n",
    );
    const collision = {
      ...actual,
      schemas: new Map([
        [resolve(directory, "dist/schemas/global-config.json"), "schemas/global-config.schema.json"],
      ]),
    };
    await expect(publishSchemaAssets(collision, resolve(directory, "output"))).rejects.toThrow("collides");
    expect(await readFile(resolve(directory, "output/schemas/global-config.schema.json"), "utf8")).toBe(
      "editor bytes\n",
    );
  });
});
