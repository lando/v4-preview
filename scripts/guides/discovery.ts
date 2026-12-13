import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { guideFixtureRoots } from "../../core/src/docs/guide-compiler/fixtures.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const isNotFound = (cause: unknown): boolean =>
  cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT";
const sourceEntries = async (root: string, dir: string): Promise<Dirent[]> => {
  try {
    return await readdir(resolve(root, dir), { withFileTypes: true });
  } catch (cause) {
    if (isNotFound(cause)) return [];
    throw cause;
  }
};

export const walkSources = async (root: string, dir: string): Promise<ReadonlyArray<string>> => {
  const entries = await sourceEntries(root, dir);
  const files = await Promise.all(
    entries.map(async (entry) => {
      const child = `${dir}/${entry.name}`;
      return entry.isDirectory()
        ? walkSources(root, child)
        : entry.isFile() && (entry.name.endsWith(".mdx") || entry.name.endsWith(".cases.ts"))
          ? [child]
          : [];
    }),
  );
  return files.flat().sort((a, b) => a.localeCompare(b));
};
export const recipeGuideRoot = "recipes";
const recipePage = (id: string) => `${recipeGuideRoot}/${id}/README.mdx`;
export const isRecipeGuideSource = (path: string): boolean => {
  const id = path.split("/")[1];
  return !!id && pagePathFor(path) === recipePage(id);
};
const discoverCatalogSources = async (
  root: string,
  dir: "recipes" | "templates",
): Promise<ReadonlyArray<string>> => {
  const entries = await sourceEntries(root, dir);
  const candidates = entries
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const page = `${dir}/${entry.name}/README.mdx`;
      return [page, casePathFor(page)];
    });
  const existing = await Promise.all(
    candidates.map(async (path) => ((await Bun.file(resolve(root, path)).exists()) ? path : undefined)),
  );
  return existing.filter((path): path is string => path !== undefined);
};
export const discoverRecipeSources = (root: string): Promise<ReadonlyArray<string>> =>
  discoverCatalogSources(root, "recipes");

export const casePathFor = (page: string): string => page.replace(/\.mdx$/, ".cases.ts");
export const pagePathFor = (path: string): string => path.replace(/\.cases\.ts$/, ".mdx");

export const discoverGuideSources = async (root = REPO_ROOT): Promise<ReadonlyArray<string>> => {
  const [guides, recipes, templates] = await Promise.all([
    walkSources(root, "docs/guides"),
    discoverRecipeSources(root),
    discoverCatalogSources(root, "templates"),
  ]);
  return [...guides, ...recipes, ...templates].sort((a, b) => a.localeCompare(b));
};

export const discoverGuideMdxFiles = async (root = REPO_ROOT): Promise<ReadonlyArray<string>> =>
  (await discoverGuideSources(root)).filter((path) => path.endsWith(".mdx"));

/** Fixtures for a guide id resolve here for every guide with that id. */
export const guideFixturesRoot = (guideId: string): string => `${guideFixtureRoots(guideId)[0].dir}/`;
export const sharedGuideFixturesRoot = `${guideFixtureRoots(undefined)[0].dir}/`;

/** Match declared shared dependencies without treating the guide page as a fixture. */
export const pathTouchesSharedFixture = (path: string, roots: readonly string[]): boolean =>
  !path.endsWith(".cases.ts") && roots.some((root) => path.startsWith(root));

/** Public guide drift counts the page and the fixtures it consumes. */
export const pathTouchesGuide = (
  path: string,
  guide: {
    readonly guidePath: string;
    readonly guideId?: string;
    readonly sharedFixtureRoots?: readonly string[];
  },
): boolean => {
  if (path.endsWith(".cases.ts")) return false;
  if (path === guide.guidePath) return true;
  return (
    (guide.guideId !== undefined && path.startsWith(guideFixturesRoot(guide.guideId))) ||
    pathTouchesSharedFixture(path, guide.sharedFixtureRoots ?? [])
  );
};
