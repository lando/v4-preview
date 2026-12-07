/**
 * Which importers a changed module reaches, by export name, for `test-affected`.
 *
 * A changed module affects an importer only through what the importer takes
 * from it. An importer that names bindings is affected when one of them is a
 * changed name; a barrel that re-exports a changed name passes that name, under
 * its exported alias, to its own importers without being affected itself. An
 * affected module passes on every name it exports. So a change behind
 * `export * from` reaches only the importers of the barrel that use one of its
 * names, not every importer of the barrel.
 *
 * Bun runs the whole module graph a test loads, so a module whose evaluation
 * can do more than bind its exports affects every module that loads it, by any
 * edge (`load`). That is assumed for a module with top-level statements other
 * than declarations, imports, and exports, with a bare `import "x"`, with a
 * decorated class or a class static block, or with no export to carry the
 * change. `const` initializers, class field initializers, and namespace bodies
 * are assumed to only produce their bindings.
 *
 * A changed module starts at `load` unless both its base and current versions
 * are known and neither has side effects or an `export *`; then it starts with
 * the union of both versions' export names, so an importer of a removed or
 * renamed export is still reached. Namespace, side-effect, `import()`, and
 * `require()` edges, and edges that are not imports (preloads, manifests,
 * literal entry references), take the whole module. An unresolved import has
 * no target to follow and is reported as uncertain by the selector.
 *
 * Type-only edges are followed like value edges. `bun test` does not
 * typecheck, so they cannot change a test's runtime result except through a
 * module load, and `import { type T }` still loads its module under
 * `verbatimModuleSyntax`. Keeping them costs little once names are followed,
 * and an under-selected spot run is worse than an over-selected one.
 *
 * Known gaps, which full CI shards cover: an initializer or called function
 * with a side effect the statement scan cannot see, and a change in which
 * other modules a changed module loads (load order, newly imported side
 * effects, new import cycles).
 */
import ts from "@typescript/typescript6";

import type { ModuleEdgeUse } from "./module-edge-scan.ts";

export type Affected =
  | { readonly kind: "load" }
  | { readonly kind: "names"; readonly names: ReadonlySet<string> };

interface ModuleShape {
  /** Names the module's own code binds, including local re-exports such as `export { x }`. */
  readonly exports: ReadonlySet<string>;
  /** Names `export { x } from` and `export * as x from` take from other modules. */
  readonly reExports: ReadonlySet<string>;
  readonly exportsAll: boolean;
  readonly sideEffects: boolean;
}

const LOAD: Affected = { kind: "load" };
const WHOLE_MODULE: readonly ModuleEdgeUse[] = [{ kind: "module" }];

const assertNever = (value: never): never => {
  throw new Error(`unhandled module edge use: ${JSON.stringify(value)}`);
};

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);

const bindingNames = (name: ts.BindingName): readonly string[] =>
  ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : bindingNames(element.name)));

const declaredNames = (statement: ts.Statement): readonly string[] => {
  if (ts.isVariableStatement(statement))
    return statement.declarationList.declarations.flatMap((declaration) => bindingNames(declaration.name));
  if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) return ["default"];
  const named =
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isEnumDeclaration(statement) ||
    ts.isModuleDeclaration(statement);
  return named && statement.name ? [statement.name.text] : [];
};

const isEffectful = (statement: ts.Statement): boolean => {
  if (ts.isImportDeclaration(statement)) return statement.importClause === undefined;
  if (ts.isClassDeclaration(statement))
    return [statement, ...statement.members].some(
      (node) =>
        ts.isClassStaticBlockDeclaration(node) ||
        (ts.canHaveDecorators(node) && (ts.getDecorators(node)?.length ?? 0) > 0),
    );
  if (ts.isExpressionStatement(statement)) return !ts.isStringLiteral(statement.expression);
  return !(
    ts.isExportDeclaration(statement) ||
    ts.isExportAssignment(statement) ||
    ts.isImportEqualsDeclaration(statement) ||
    ts.isVariableStatement(statement) ||
    ts.isFunctionDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isEnumDeclaration(statement) ||
    ts.isModuleDeclaration(statement) ||
    ts.isEmptyStatement(statement)
  );
};

const moduleShape = (source: ts.SourceFile): ModuleShape => {
  const exports = new Set<string>();
  const reExports = new Set<string>();
  let exportsAll = false;
  let sideEffects = false;
  for (const statement of source.statements) {
    if (isEffectful(statement)) sideEffects = true;
    if (ts.isExportAssignment(statement)) exports.add("default");
    else if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      const names = statement.moduleSpecifier ? reExports : exports;
      if (!clause) exportsAll = true;
      else if (ts.isNamespaceExport(clause)) names.add(clause.name.text);
      else for (const element of clause.elements) names.add(element.name.text);
    } else if (hasModifier(statement, ts.SyntaxKind.ExportKeyword))
      for (const name of declaredNames(statement)) exports.add(name);
  }
  return { exports, reExports, exportsAll, sideEffects };
};

/**
 * The state of a module that consumes a changed name. Its re-exports come from
 * other modules, so only its own exports carry the change.
 */
const changedModule = (shape: ModuleShape | undefined): Affected =>
  !shape || shape.sideEffects || shape.exports.size === 0 ? LOAD : { kind: "names", names: shape.exports };

/** The start state of a changed file, from its current and base versions where they exist. */
export const changedRoot = (
  sources: readonly (ts.SourceFile | undefined)[],
  baseKnown: boolean,
): Affected => {
  const versions = sources.filter((source) => source !== undefined).map(moduleShape);
  if (!baseKnown || versions.length === 0) return LOAD;
  if (versions.some((shape) => shape.sideEffects || shape.exportsAll)) return LOAD;
  // A changed module's re-export list may itself be the change.
  const names = new Set(versions.flatMap((shape) => [...shape.exports, ...shape.reExports]));
  return names.size === 0 ? LOAD : { kind: "names", names };
};

const mergeAffected = (left: Affected | undefined, right: Affected): Affected => {
  if (!left) return right;
  if (left.kind === "load" || right.kind === "load") return LOAD;
  return { kind: "names", names: new Set([...left.names, ...right.names]) };
};

const grows = (before: Affected | undefined, after: Affected): boolean =>
  !before ||
  (before.kind === "names" &&
    (after.kind === "load" || [...after.names].some((name) => !before.names.has(name))));

/** What reaches `importer` over its edges to a module in state `state`. */
const transfer = (
  state: Affected,
  uses: readonly ModuleEdgeUse[],
  importer: ModuleShape | undefined,
): Affected | undefined => {
  if (state.kind === "load") return LOAD;
  const passed = new Set<string>();
  let consumed = false;
  for (const use of uses.length > 0 ? uses : WHOLE_MODULE) {
    switch (use.kind) {
      case "module":
        consumed = true;
        break;
      case "bindings":
        if (use.names.some((name) => state.names.has(name))) consumed = true;
        break;
      case "re-export":
        for (const binding of use.bindings)
          if (state.names.has(binding.imported)) passed.add(binding.exported);
        break;
      case "re-export-all":
        for (const name of state.names) if (name !== "default") passed.add(name);
        break;
      case "re-export-namespace":
        passed.add(use.exported);
        break;
      default:
        return assertNever(use);
    }
  }
  const reExported: Affected | undefined = passed.size > 0 ? { kind: "names", names: passed } : undefined;
  if (!consumed) return reExported;
  const own = changedModule(importer);
  return reExported ? mergeAffected(own, reExported) : own;
};

interface BindingGraph {
  /** Importers of `node`, sorted, without a preload's lazy loads. */
  readonly importers: (node: string) => readonly string[];
  /** How `from` uses `to`; empty when the edge is not an import. */
  readonly uses: (from: string, to: string) => readonly ModuleEdgeUse[];
  readonly shape: (file: string) => ModuleShape | undefined;
}

export const bindingGraph = (input: {
  readonly reverse: ReadonlyMap<string, ReadonlySet<string>>;
  /** Uses keyed by `from\0to`. */
  readonly uses: ReadonlyMap<string, readonly ModuleEdgeUse[]>;
  readonly sources: ReadonlyMap<string, ts.SourceFile>;
  /** `importer\0module` loads that are not edges, such as a preload's lazy loads. */
  readonly lazyImports: ReadonlySet<string>;
}): BindingGraph => {
  const shapes = new Map<string, ModuleShape | undefined>();
  return {
    importers: (node) =>
      [...(input.reverse.get(node) ?? [])]
        .sort()
        .filter((importer) => !input.lazyImports.has(`${importer}\0${node}`)),
    uses: (from, to) => input.uses.get(`${from}\0${to}`) ?? [],
    shape: (file) => {
      if (!shapes.has(file)) {
        const source = input.sources.get(file);
        shapes.set(file, source && moduleShape(source));
      }
      return shapes.get(file);
    },
  };
};

/**
 * Every module a change at `root` reaches, in discovery order, with the first
 * path that reached it. `seeds` reference the root by a literal, not an import,
 * and are visited after the root's importers.
 */
export const reachedModules = (
  graph: BindingGraph,
  start: { readonly root: string; readonly state: Affected; readonly seeds: readonly string[] },
): ReadonlyMap<string, readonly string[]> => {
  const states = new Map<string, Affected>([[start.root, start.state]]);
  const witnesses = new Map<string, readonly string[]>([[start.root, [start.root]]]);
  const queue: string[] = [start.root];
  const reach = (node: string, state: Affected, via: readonly string[]): void => {
    const before = states.get(node);
    if (!grows(before, state)) return;
    states.set(node, mergeAffected(before, state));
    if (!witnesses.has(node)) witnesses.set(node, [...via, node]);
    queue.push(node);
  };
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head];
    const state = node === undefined ? undefined : states.get(node);
    const witness = node === undefined ? undefined : witnesses.get(node);
    if (node === undefined || !state || !witness) continue;
    for (const importer of graph.importers(node)) {
      const reached = transfer(state, graph.uses(importer, node), graph.shape(importer));
      if (reached) reach(importer, reached, witness);
    }
    if (head === 0)
      for (const seed of start.seeds) reach(seed, changedModule(graph.shape(seed)), [start.root]);
  }
  return witnesses;
};
