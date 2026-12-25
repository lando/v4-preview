import { defineCollection } from "astro:content";
import { readFile } from "node:fs/promises";
import { docsSchema } from "@astrojs/starlight/schema";
import { GuidePlatform } from "@lando/sdk/docs/components";
import { type DataStore, type Loader, type LoaderContext, type ParseDataOptions, glob } from "astro/loaders";
import { z } from "astro/zod";
import { catalogReadmePageId, catalogReadmePatterns, docsPatterns } from "./lib/source-links.ts";
import { normalizeContentMetadata } from "./lib/titles.ts";

export { docsPatterns };

type AssetDataStore = DataStore & {
  readonly addAssetImport: (assetImport: string, filePath?: string) => void;
  readonly addAssetImports: (assetImports: string[], filePath?: string) => void;
};

const hasAssetMethods = (store: DataStore): store is AssetDataStore =>
  "addAssetImport" in store &&
  typeof store.addAssetImport === "function" &&
  "addAssetImports" in store &&
  typeof store.addAssetImports === "function";

const scopedStore = (store: DataStore, includesId: (id: string) => boolean): AssetDataStore => {
  if (!hasAssetMethods(store)) {
    throw new TypeError("Astro content store does not expose asset import methods.");
  }

  return {
    get: <TData extends Record<string, unknown> = Record<string, unknown>>(key: string) =>
      includesId(key) ? store.get<TData>(key) : undefined,
    entries: () => store.entries().filter(([id]) => includesId(id)),
    values: () => store.values().filter((entry) => includesId(entry.id)),
    keys: () => store.keys().filter(includesId),
    set: (entry) => store.set(entry),
    delete: (key) => {
      if (includesId(key)) store.delete(key);
    },
    clear: () => {
      for (const key of store.keys().filter(includesId)) store.delete(key);
    },
    has: (key) => includesId(key) && store.has(key),
    addAssetImport: (assetImport, filePath) => store.addAssetImport(assetImport, filePath),
    addAssetImports: (assetImports, filePath) => store.addAssetImports(assetImports, filePath),
    addModuleImport: (fileName) => store.addModuleImport(fileName),
  };
};

const withDerivedMetadata = (loader: Loader): Loader => ({
  name: `derived-${loader.name}`,
  load: async (context) => {
    const parseData: LoaderContext["parseData"] = async <TData extends Record<string, unknown>>(
      props: ParseDataOptions<TData>,
    ): Promise<TData> => {
      const source = props.filePath === undefined ? "" : await readFile(props.filePath, "utf8");
      const data = normalizeContentMetadata(props.data, source, props.id);
      return context.parseData({ ...props, data });
    };

    await loader.load({ ...context, parseData });
  },
});

const docsLoader = withDerivedMetadata(
  glob({
    base: ".",
    pattern: [...docsPatterns],
  }),
);

const catalogLoader = withDerivedMetadata(
  glob({
    base: "..",
    pattern: [...catalogReadmePatterns],
    generateId: ({ entry }) => catalogReadmePageId(entry),
  }),
);

const isCatalogId = (id: string): boolean => id.startsWith("recipes/") || id.startsWith("templates/");
const isDocsId = (id: string): boolean => !isCatalogId(id);

const publicDocsLoader = {
  name: "lando-public-docs",
  load: async (context) => {
    await docsLoader.load({ ...context, store: scopedStore(context.store, isDocsId) });
    await catalogLoader.load({ ...context, store: scopedStore(context.store, isCatalogId) });
  },
} satisfies Loader;

const guidePlatform = z.enum(GuidePlatform.literals);
const guideSkip = z.object({
  reason: z.string(),
  until: z.string().optional(),
});
const guideVariant = z.object({
  skip: guideSkip.optional(),
  tags: z.array(z.string()).optional(),
  platforms: z.array(guidePlatform).optional(),
});
const guideFrontmatter = z.object({
  id: z.string().optional(),
  defaultLayer: z.enum(["scenario", "e2e"]).optional(),
  provider: z.literal("test").optional(),
  timeout: z.number().int().positive().optional(),
  platforms: z.array(guidePlatform).optional(),
  tags: z.array(z.string()).optional(),
  tabs: z.array(z.string()).min(1).optional(),
  axes: z.record(z.string(), z.array(z.string()).min(1)).optional(),
  variants: z.record(z.string(), guideVariant).optional(),
  skip: guideSkip.optional(),
  deprecated: z
    .object({
      since: z.string(),
      removeIn: z.string().optional(),
      severity: z.enum(["info", "warn", "error"]).optional(),
      replacement: z.string().optional(),
      note: z.string(),
      docsUrl: z.url().optional(),
      ticket: z.string().optional(),
    })
    .optional(),
});

export const collections = {
  docs: defineCollection({
    loader: publicDocsLoader,
    schema: docsSchema({ extend: guideFrontmatter }),
  }),
} as const;
