import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { guideFixtureRoots } from "../../core/src/docs/guide-compiler/fixtures.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const isNotFound = (cause: unknown): boolean =>
  cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT";
const walkMdx = async (root: string, dir: string): Promise<ReadonlyArray<string>> => {
  let entries: Dirent[];
  try {
    entries = await readdir(resolve(root, dir), { withFileTypes: true });
  } catch (cause) {
    if (isNotFound(cause)) return [];
    throw cause;
  }
  const files = await Promise.all(
    entries.map(async (entry) => {
      const child = `${dir}/${entry.name}`;
      return entry.isDirectory()
        ? walkMdx(root, child)
        : entry.isFile() && entry.name.endsWith(".mdx")
          ? [child]
          : [];
    }),
  );
  return files.flat().sort((a, b) => a.localeCompare(b));
};
const discoverReadmes = async (
  root: string,
  dir: "recipes" | "templates",
): Promise<ReadonlyArray<string>> => {
  let entries: Dirent[];
  try {
    entries = await readdir(resolve(root, dir), { withFileTypes: true });
  } catch (cause) {
    if (isNotFound(cause)) return [];
    throw cause;
  }
  const candidates = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${dir}/${entry.name}/README.mdx`);
  const existing = await Promise.all(
    candidates.map(async (path) => ((await Bun.file(resolve(root, path)).exists()) ? path : undefined)),
  );
  return existing.filter((path): path is string => path !== undefined);
};
export const discoverGuideMdxFiles = async (root = REPO_ROOT): Promise<ReadonlyArray<string>> => {
  const [guides, recipes, templates] = await Promise.all([
    walkMdx(root, "docs/guides"),
    discoverReadmes(root, "recipes"),
    discoverReadmes(root, "templates"),
  ]);
  return [...guides, ...recipes, ...templates].sort((a, b) => a.localeCompare(b));
};

/** Fixtures for a guide id resolve here for every guide with that id. */
export const guideFixturesRoot = (guideId: string): string => `${guideFixtureRoots(guideId)[0].dir}/`;
export const sharedGuideFixturesRoot = `${guideFixtureRoots(undefined)[0].dir}/`;

/** Match declared shared dependencies without treating the guide page as a fixture. */
export const pathTouchesSharedFixture = (path: string, roots: readonly string[]): boolean =>
  !path.endsWith(".cases.ts") && roots.some((root) => path.startsWith(root));

/**
 * The one predicate for "this path touches this guide": the guide's MDX or a
 * file under its local fixtures or a shared fixture it consumes. A case file
 * touches nothing until cases compile.
 */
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
