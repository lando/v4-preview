import { relative, resolve } from "node:path";
import ts from "@typescript/typescript6";
import type { WorkspacePackage } from "./boundary/graph.ts";
import { readFileAtCommit, resolveMergeBase } from "./git-changes.ts";
import {
  type DependencyOwners,
  changedFields,
  dependencyChange,
  lockConsumers,
  manifestConsumers,
} from "./test-affected-dependencies.ts";
import { norm } from "./test-affected-sources.ts";

/**
 * Top-level manifest fields nothing reads except as package metadata: not Bun's
 * module resolution, `bun install`, builds, packaging, plugin discovery, or the
 * codegen that runs bundled plugins to derive gitignored command surfaces.
 * A change confined to these (and `exports`) reaches only modules that read the
 * manifest as data. Dependency-only changes use the workspace graph separately.
 */
const METADATA_FIELDS: ReadonlySet<string> = new Set([
  "author",
  "bugs",
  "contributors",
  "description",
  "funding",
  "homepage",
  "keywords",
  "license",
  "repository",
]);

/** How one changed configuration file reaches tests. */
type ConfigChange =
  | { readonly kind: "broad"; readonly path: string }
  | {
      readonly kind: "dependencies";
      readonly path: string;
      readonly owners: DependencyOwners;
      readonly fields?: ReadonlySet<string>;
    }
  | { readonly kind: "tsconfig"; readonly path: string }
  | {
      readonly kind: "fields";
      readonly path: string;
      readonly fields: ReadonlySet<string>;
      readonly specifiers: readonly string[];
    };

export interface ConfigImpact {
  readonly dependencyOwners: ReadonlyMap<string, DependencyOwners>;
  /** The first changed configuration file that selects every test. */
  readonly broadPath?: string;
  /** Workspace export specifier -> absolute path of the manifest whose change re-targets it. */
  readonly exportManifests: ReadonlyMap<string, string>;
  /** Absolute path of each workspace manifest whose change is attributable -> its changed top-level fields. */
  readonly changedFields: ReadonlyMap<string, ReadonlySet<string>>;
  /** The same manifests by repository-relative path -> sorted changed fields, for reporting. */
  readonly manifestFields: ReadonlyMap<string, readonly string[]>;
  /** Tsconfigs whose change is typecheck-only; select their reader tests, not every test. */
  readonly tsconfigPaths: readonly string[];
}

/**
 * Whether a module that imports a JSON manifest as data can observe a change to
 * `fields`. Only a default import used solely as `binding.<field>`, or named
 * imports, naming none of `fields`, cannot.
 */
const readsManifestFields = (
  source: ts.SourceFile,
  specifier: string,
  fields: ReadonlySet<string>,
): boolean => {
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
      if (fields.has((element.propertyName ?? element.name).text)) return true;
  }
  let observed = false;
  const visit = (node: ts.Node): void => {
    if (observed || ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node) && bindings.has(node.text)) {
      const parent = node.parent;
      observed = !ts.isPropertyAccessExpression(parent) || fields.has(parent.name.text);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return observed;
};

type Manifest = Readonly<Record<string, unknown>>;

const asRecord = (value: unknown): Manifest | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Manifest) : undefined;

const parseManifest = (text: string | undefined): Manifest | undefined => {
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return asRecord(parsed);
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

/**
 * Compiler options Bun's transpiler and resolver never read: a change confined
 * to these (plus references/include/exclude/files) can only move typecheck
 * verdicts. Anything else, including unknown keys and `extends`, stays broad.
 */
const TYPECHECK_ONLY_COMPILER_OPTIONS: ReadonlySet<string> = new Set([
  "allowUmdGlobalAccess",
  "checkJs",
  "exactOptionalPropertyTypes",
  "forceConsistentCasingInFileNames",
  "incremental",
  "lib",
  "noEmit",
  "noFallthroughCasesInSwitch",
  "noImplicitAny",
  "noImplicitOverride",
  "noImplicitReturns",
  "noImplicitThis",
  "noPropertyAccessFromIndexSignature",
  "noUncheckedIndexedAccess",
  "noUncheckedSideEffectImports",
  "noUnusedLocals",
  "noUnusedParameters",
  "skipDefaultLibCheck",
  "skipLibCheck",
  "strict",
  "strictBindCallApply",
  "strictBuiltinIteratorReturn",
  "strictFunctionTypes",
  "strictNullChecks",
  "strictPropertyInitialization",
  "typeRoots",
  "types",
  "useUnknownInCatchVariables",
]);

const TYPECHECK_ONLY_TSCONFIG_KEYS: ReadonlySet<string> = new Set([
  "compilerOptions",
  "exclude",
  "files",
  "include",
  "references",
]);

const parseTsconfig = (text: string | undefined): Manifest | undefined => {
  if (text === undefined) return undefined;
  const parsed = ts.parseConfigFileTextToJson("tsconfig.json", text);
  if (parsed.error !== undefined) return undefined;
  return asRecord(parsed.config);
};

/** True when the tsconfig diff cannot change what Bun loads or runs. */
const typecheckOnlyTsconfigChange = (before: Manifest, after: Manifest): boolean => {
  for (const key of changedFields(before, after)) {
    if (!TYPECHECK_ONLY_TSCONFIG_KEYS.has(key)) return false;
    if (key !== "compilerOptions") continue;
    const oldOptions = before.compilerOptions;
    const newOptions = after.compilerOptions;
    const oldRecord = asRecord(oldOptions);
    const newRecord = asRecord(newOptions);
    if (
      (oldOptions !== undefined && oldRecord === undefined) ||
      (newOptions !== undefined && newRecord === undefined)
    )
      return false;
    for (const option of changedFields(oldRecord ?? {}, newRecord ?? {}))
      if (!TYPECHECK_ONLY_COMPILER_OPTIONS.has(option)) return false;
  }
  return true;
};

const TSCONFIG_PATH = /(?:^|\/)tsconfig[^/]*\.json$/u;

/** Specifiers whose resolution differs, or undefined when the selector cannot enumerate them. */
const changedSpecifiers = (before: Manifest, after: Manifest): readonly string[] | undefined => {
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

/** The change to a manifest, or undefined when it may alter resolution or installation. */
const attributeChange = (
  path: string,
  before: Manifest,
  after: Manifest,
  fields: ReadonlySet<string>,
): Extract<ConfigChange, { kind: "fields" }> | undefined => {
  if ([...fields].some((field) => field !== "exports" && !METADATA_FIELDS.has(field))) return undefined;
  const specifiers = fields.has("exports") ? changedSpecifiers(before, after) : [];
  return specifiers && { kind: "fields", path, fields, specifiers };
};

/**
 * Specifiers that load an attributably changed manifest as data without reading
 * any changed field; neither the import nor its specifier literal links the
 * module to that change.
 */
export const blindManifestImports = (
  source: ts.SourceFile,
  changedManifestFields: (specifier: string) => ReadonlySet<string> | undefined,
): ReadonlySet<string> =>
  new Set(
    source.statements.flatMap((statement) => {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return [];
      const specifier = statement.moduleSpecifier.text;
      const fields = changedManifestFields(specifier);
      return fields && !readsManifestFields(source, specifier, fields) ? [specifier] : [];
    }),
  );

/**
 * Whether a literal in the module at repository-relative POSIX path `path` may
 * name any workspace manifest: a bare `package.json` joined onto a computed
 * directory, a template tail, or a glob. Only tests and repository scripts read
 * workspace manifests this way; production code reaches its own manifest
 * through an import.
 */
export const namesAnyManifest = (path: string, value: string): boolean =>
  /(?:^|\/)(?:test|scripts)\//u.test(path) &&
  (value === "package.json" ||
    value === "/package.json" ||
    (value.endsWith("/package.json") && value.includes("*")));

const readAfter = async (absolute: string): Promise<string | undefined> => {
  try {
    return await Bun.file(absolute).text();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
};

export const classifyConfigChanges = async (input: {
  readonly root: string;
  readonly paths: readonly string[];
  readonly packages: ReadonlyMap<string, WorkspacePackage>;
  readonly baseRef: string | undefined;
}): Promise<ConfigImpact> => {
  const manifests = new Set(
    [...input.packages.values()].map((entry) => resolve(entry.directory, "package.json")),
  );
  // Guide and recipe inputs are data files. Keep them in the fixture reader
  // graph, even if their basename matches one of the repository's tools.
  const paths = input.paths.filter(
    (path) =>
      !/^(?:docs\/guides\/[^/]+\/fixtures|recipes\/[^/]+\/(?:fixtures|\.scaffold))\//u.test(path) ||
      manifests.has(resolve(input.root, path)),
  );
  const { baseRef } = input;
  const mergeBase =
    baseRef !== undefined &&
    paths.some(
      (path) => path === "bun.lock" || manifests.has(resolve(input.root, path)) || TSCONFIG_PATH.test(path),
    )
      ? await resolveMergeBase(input.root, baseRef, "HEAD")
      : undefined;
  const changes = await Promise.all(
    paths.map(async (path): Promise<ConfigChange> => {
      const absolute = resolve(input.root, path);
      if (mergeBase === undefined) return { kind: "broad", path };
      if (path === "bun.lock") {
        const owners = lockConsumers(
          await readFileAtCommit(input.root, mergeBase, path),
          await readAfter(absolute),
          new Map(
            [...input.packages].map(([name, entry]) => [norm(relative(input.root, entry.directory)), name]),
          ),
        );
        return owners ? { kind: "dependencies", path, owners } : { kind: "broad", path };
      }
      if (TSCONFIG_PATH.test(path)) {
        const before = parseTsconfig(await readFileAtCommit(input.root, mergeBase, path));
        const after = parseTsconfig(await readAfter(absolute));
        return before && after && typecheckOnlyTsconfigChange(before, after)
          ? { kind: "tsconfig", path }
          : { kind: "broad", path };
      }
      if (!manifests.has(absolute)) return { kind: "broad", path };
      const before = parseManifest(await readFileAtCommit(input.root, mergeBase, path));
      const after = parseManifest(await readAfter(absolute));
      if (!before || !after) return { kind: "broad", path };
      const fields = changedFields(before, after);
      if (dependencyChange(fields)) {
        const owners = await manifestConsumers(input.root, input.packages, path, fields);
        return owners ? { kind: "dependencies", path, fields, owners } : { kind: "broad", path };
      }
      return attributeChange(path, before, after, fields) ?? { kind: "broad", path };
    }),
  );
  const broadPath = changes.find((change) => change.kind === "broad")?.path;
  const dependencyOwners = new Map<string, DependencyOwners>();
  const exportManifests = new Map<string, string>();
  const fields = new Map<string, ReadonlySet<string>>();
  const manifestFields = new Map<string, readonly string[]>();
  const tsconfigPaths: string[] = [];
  for (const change of changes) {
    if (change.kind === "tsconfig") tsconfigPaths.push(change.path);
    if (change.kind === "dependencies") dependencyOwners.set(change.path, change.owners);
    if (!("fields" in change) || !change.fields) continue;
    const manifest = resolve(input.root, change.path);
    fields.set(manifest, change.fields);
    manifestFields.set(change.path, [...change.fields].sort());
    if (change.kind === "fields")
      for (const specifier of change.specifiers) exportManifests.set(specifier, manifest);
  }
  return {
    ...(broadPath === undefined ? {} : { broadPath }),
    dependencyOwners,
    exportManifests,
    changedFields: fields,
    manifestFields,
    tsconfigPaths: broadPath === undefined ? tsconfigPaths : [],
  };
};
