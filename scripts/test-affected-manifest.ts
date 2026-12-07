import { resolve } from "node:path";
import ts from "@typescript/typescript6";

import type { WorkspacePackage } from "./boundary/graph.ts";
import { readFileAtCommit, resolveMergeBase } from "./git-changes.ts";

/** How one changed configuration file reaches tests. */
type ConfigChange =
  | { readonly kind: "broad"; readonly path: string }
  | { readonly kind: "exports"; readonly path: string; readonly specifiers: readonly string[] };

export interface ConfigImpact {
  /** The first changed configuration file that selects every test. */
  readonly broadPath?: string;
  /** Workspace export specifier -> absolute path of the manifest whose change re-targets it. */
  readonly exportManifests: ReadonlyMap<string, string>;
  /** Absolute paths of workspace manifests whose only change is in `exports`. */
  readonly exportsOnlyManifests: ReadonlySet<string>;
}

/**
 * Whether a module that imports a JSON manifest as data can observe its
 * `exports` field. Only a default import used solely as `binding.<field>`,
 * or named imports, with no field named `exports`, cannot.
 */
const readsManifestExports = (source: ts.SourceFile, specifier: string): boolean => {
  const clauses = source.statements.flatMap((statement) =>
    ts.isImportDeclaration(statement) &&
    ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.moduleSpecifier.text === specifier
      ? [statement.importClause]
      : [],
  );
  const bindings = new Set<string>();
  for (const clause of clauses) {
    if (!clause) continue;
    if (clause.name) bindings.add(clause.name.text);
    const named = clause.namedBindings;
    if (named && !ts.isNamedImports(named)) return true;
    for (const element of named?.elements ?? [])
      if ((element.propertyName ?? element.name).text === "exports") return true;
  }
  let observed = false;
  const visit = (node: ts.Node): void => {
    if (observed || ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node) && bindings.has(node.text)) {
      const parent = node.parent;
      observed = !ts.isPropertyAccessExpression(parent) || parent.name.text === "exports";
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return observed;
};

type Manifest = Readonly<Record<string, unknown>>;

const parseManifest = (text: string | undefined): Manifest | undefined => {
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Manifest)
      : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/** Subpath -> serialized target, with the root sugar forms expanded to `"."`. */
const exportEntries = (value: unknown): ReadonlyMap<string, string> | undefined => {
  if (value === undefined) return new Map();
  if (typeof value === "string" || Array.isArray(value)) return new Map([[".", JSON.stringify(value)]]);
  if (typeof value !== "object" || value === null) return undefined;
  const keys = Object.keys(value);
  const subpaths = keys.filter((key) => key.startsWith("."));
  if (subpaths.length === 0) return new Map([[".", JSON.stringify(value)]]);
  if (subpaths.length !== keys.length) return undefined;
  return new Map(Object.entries(value).map(([key, target]) => [key, JSON.stringify(target)]));
};

/** Specifiers whose resolution differs, or undefined when the diff is not exports-only. */
const changedSpecifiers = (before: Manifest, after: Manifest): readonly string[] | undefined => {
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  fields.delete("exports");
  for (const field of fields)
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) return undefined;
  const name = after.name;
  const old = exportEntries(before.exports);
  const next = exportEntries(after.exports);
  if (typeof name !== "string" || !old || !next) return undefined;
  const subpaths = [...new Set([...old.keys(), ...next.keys()])].filter(
    (subpath) => old.get(subpath) !== next.get(subpath),
  );
  // A pattern subpath matches specifiers the selector's resolver cannot enumerate.
  if (subpaths.some((subpath) => subpath.includes("*"))) return undefined;
  return subpaths.map((subpath) => (subpath === "." ? name : `${name}${subpath.slice(1)}`));
};

/**
 * Specifiers that load an exports-only-changed manifest as data without
 * reading its `exports`; neither the import nor its specifier literal links
 * the module to that change.
 */
export const blindManifestImports = (
  source: ts.SourceFile,
  isExportsOnlyManifest: (specifier: string) => boolean,
): ReadonlySet<string> =>
  new Set(
    source.statements.flatMap((statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      isExportsOnlyManifest(statement.moduleSpecifier.text) &&
      !readsManifestExports(source, statement.moduleSpecifier.text)
        ? [statement.moduleSpecifier.text]
        : [],
    ),
  );

export const classifyConfigChanges = async (input: {
  readonly root: string;
  readonly paths: readonly string[];
  readonly packages: ReadonlyMap<string, WorkspacePackage>;
  readonly baseRef: string | undefined;
}): Promise<ConfigImpact> => {
  const manifests = new Set(
    [...input.packages.values()].map((entry) => resolve(entry.directory, "package.json")),
  );
  const { baseRef } = input;
  const mergeBase =
    baseRef !== undefined && input.paths.some((path) => manifests.has(resolve(input.root, path)))
      ? await resolveMergeBase(input.root, baseRef, "HEAD")
      : undefined;
  const changes = await Promise.all(
    input.paths.map(async (path): Promise<ConfigChange> => {
      const absolute = resolve(input.root, path);
      if (mergeBase === undefined || !manifests.has(absolute)) return { kind: "broad", path };
      const before = parseManifest(await readFileAtCommit(input.root, mergeBase, path));
      const after = parseManifest(await Bun.file(absolute).text());
      const specifiers = before && after ? changedSpecifiers(before, after) : undefined;
      return specifiers ? { kind: "exports", path, specifiers } : { kind: "broad", path };
    }),
  );
  const broadPath = changes.find((change) => change.kind === "broad")?.path;
  const exportManifests = new Map<string, string>();
  const exportsOnlyManifests = new Set<string>();
  for (const change of changes) {
    if (change.kind === "broad") continue;
    const manifest = resolve(input.root, change.path);
    exportsOnlyManifests.add(manifest);
    for (const specifier of change.specifiers) exportManifests.set(specifier, manifest);
  }
  return { ...(broadPath === undefined ? {} : { broadPath }), exportManifests, exportsOnlyManifests };
};
