import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  SERIALIZED_FIXTURE_FILES,
  isSerializedElement,
} from "../../core/src/docs/guide-compiler/llms-serialization.ts";
import { walkAllNodes } from "./editorial-lint.ts";
import { type FixtureSnippet, collectFixtureSnippets } from "./fixture-snippet-lint.ts";
import { type GuideLintDiagnostic, diagnostic } from "./lint-diagnostic.ts";
import { type MdxNode, elementChildren, propsOf } from "./mdx.ts";

export interface GuideFixtureInventoryEntry {
  readonly name: string;
  readonly sourcePath: string;
  readonly scope: "local" | "shared";
  readonly kind: "directory" | "symlink" | "other";
  readonly symlinkPaths?: ReadonlyArray<string>;
  /** Which of `SERIALIZED_FIXTURE_FILES` the fixture directory holds as regular files. */
  readonly serializedFiles: ReadonlyArray<string>;
}
const entriesAt = async (path: string): Promise<ReadonlyArray<Dirent<string>>> => {
  try {
    return await readdir(path, { encoding: "utf8", withFileTypes: true });
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
};
const symlinkDescendants = async (root: string, dir: string): Promise<ReadonlyArray<string>> => {
  const paths: string[] = [];
  for (const entry of await entriesAt(resolve(root, dir))) {
    const path = `${dir}/${entry.name}`;
    if (entry.isSymbolicLink()) paths.push(path);
    else if (entry.isDirectory()) paths.push(...(await symlinkDescendants(root, path)));
  }
  return paths;
};
export const buildFixtureInventory = async (
  root: string,
  guideId: string,
  guideRoot = "docs/guides",
): Promise<ReadonlyArray<GuideFixtureInventoryEntry>> => {
  const inventory: GuideFixtureInventoryEntry[] = [];
  const roots = [
    { dir: `${guideRoot}/${guideId}/fixtures`, scope: "local" },
    { dir: `${guideRoot}/fixtures`, scope: "shared" },
  ] as const;
  for (const { dir, scope } of roots) {
    for (const entry of await entriesAt(resolve(root, dir))) {
      const sourcePath = `${dir}/${entry.name}`;
      const kind = entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : "other";
      const symlinkPaths = kind === "directory" ? await symlinkDescendants(root, sourcePath) : [];
      const serializedFiles =
        kind === "directory"
          ? (await entriesAt(resolve(root, sourcePath)))
              .filter((file) => file.isFile() && SERIALIZED_FIXTURE_FILES.some((name) => name === file.name))
              .map((file) => file.name)
          : [];
      inventory.push({
        name: entry.name,
        sourcePath,
        scope,
        kind,
        ...(symlinkPaths.length === 0 ? {} : { symlinkPaths }),
        serializedFiles,
      });
    }
  }
  return inventory;
};
const serializedFixtureReferences = (
  node: MdxNode,
  sourcePath: string,
  found: Map<string, MdxNode>,
): Map<string, MdxNode> => {
  if (typeof node.name === "string") {
    const props = node.attributes?.some((attribute) => attribute.name === "render")
      ? propsOf(node, sourcePath)
      : undefined;
    if (!isSerializedElement(node.name, props?.render)) return found;
    const name = node.name === "UseFixture" ? (props ?? propsOf(node, sourcePath)).name : undefined;
    if (typeof name === "string" && !found.has(name)) found.set(name, node);
  }
  for (const child of node.children ?? []) serializedFixtureReferences(child, sourcePath, found);
  return found;
};
const serializerDiagnostics = (
  sourcePath: string,
  root: MdxNode,
  fixtures: ReadonlyArray<GuideFixtureInventoryEntry>,
): ReadonlyArray<GuideLintDiagnostic> =>
  [...serializedFixtureReferences(root, sourcePath, new Map())].flatMap(([name, node]) => {
    // The serializer prints the first fixture root holding the name, local before shared, whatever
    // the entry is. A stray file with no fixture directory behind it is `guide.fixture.missing`; one
    // that shadows a fixture directory of the same name still breaks the serializer.
    const named = fixtures.filter((entry) => entry.name === name);
    const served = named[0];
    const shadowsDirectory = named.some((entry) => entry.kind !== "other");
    return served !== undefined &&
      served.kind !== "symlink" &&
      (served.kind === "directory" ? served.serializedFiles.length === 0 : shadowsDirectory)
      ? [
          diagnostic(
            sourcePath,
            node,
            "guide.fixture.unserializable",
            served.kind === "directory"
              ? `Fixture "${name}" at "${served.sourcePath}" has none of the files the docs serializer prints (${SERIALIZED_FIXTURE_FILES.join(", ")}). Add its Landofile, or an empty .lando.stop when the fixture has none.`
              : `Fixture "${name}" at "${served.sourcePath}" is a file that shadows the shared fixture of that name, so the docs serializer cannot print it. Remove the file.`,
          ),
        ]
      : [];
  });
export const lintFixtures = (
  sourcePath: string,
  root: MdxNode,
  context: {
    readonly frontmatter: Record<string, unknown>;
    readonly fixtures: ReadonlyArray<GuideFixtureInventoryEntry>;
  },
): { readonly diagnostics: readonly GuideLintDiagnostic[]; readonly snippets: readonly FixtureSnippet[] } => {
  const diagnostics: GuideLintDiagnostic[] = [];
  const references = new Map<string, MdxNode>();
  walkAllNodes(root, (node) => {
    if (node.name !== "UseFixture") return;
    const name = propsOf(node, sourcePath).name;
    if (typeof name === "string" && !references.has(name)) references.set(name, node);
  });
  for (const [name, node] of references) {
    const entries = context.fixtures.filter((entry) => entry.name === name && entry.kind !== "other");
    if (entries.length === 0)
      diagnostics.push(
        diagnostic(
          sourcePath,
          node,
          "guide.fixture.missing",
          `<UseFixture name="${name}"> does not resolve to a fixture directory.`,
        ),
      );
    for (const entry of entries) {
      for (const path of entry.kind === "symlink" ? [entry.sourcePath] : (entry.symlinkPaths ?? []))
        diagnostics.push(
          diagnostic(
            sourcePath,
            node,
            "guide.fixture.symlink",
            `Fixture "${name}" contains a symbolic link at "${path}" and cannot be copied immutably.`,
          ),
        );
    }
  }
  diagnostics.push(...serializerDiagnostics(sourcePath, root, context.fixtures));
  const anchor = elementChildren(root).find((node) => node.name === "Guide") ?? root;
  for (const entry of context.fixtures) {
    if (entry.scope === "local" && entry.kind !== "other" && !references.has(entry.name))
      diagnostics.push(
        diagnostic(
          sourcePath,
          anchor,
          "guide.fixture.unused",
          `Fixture "${entry.name}" is not referenced by any <UseFixture> in guide "${typeof context.frontmatter.id === "string" ? context.frontmatter.id : ""}".`,
        ),
      );
  }
  const snippets = collectFixtureSnippets(root, { sourcePath, references, diagnostics });
  return { diagnostics, snippets };
};
