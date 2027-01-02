import { existsSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import type ts from "@typescript/typescript6";

import { loadWorkspacePackages, resolveFile, resolveWorkspaceSpecifier } from "./boundary/graph.ts";
import { scanLiterals } from "./boundary/literals.ts";
import { readFileAtCommit, resolveMergeBase } from "./git-changes.ts";
import { type ModuleEdgeUse, scanModuleEdgesFromSource } from "./module-edge-scan.ts";
import * as bindings from "./test-affected-bindings.ts";
import { blindManifestImports, classifyConfigChanges, namesAnyManifest } from "./test-affected-manifest.ts";
import { modelPreloads } from "./test-affected-preload.ts";
import {
  SOURCE,
  configuredPreloads,
  fixtureApp,
  joinedLiterals,
  literalDynamic,
  norm,
  parseSource,
  referenceMatches,
  relativePath,
  reservedPluginName,
  sorted,
  sourceFiles,
  staticSpecifierStarts,
} from "./test-affected-sources.ts";
import { collectShardedTestFiles } from "./test-shards.ts";

const ROOT = resolve(import.meta.dirname, "..");
const CONFIG = /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|bunfig\.toml|bun\.lock|\.bun-version)$/u;

export interface Selection {
  readonly changed: readonly string[];
  readonly eligibleCount: number;
  readonly selected: readonly string[];
  readonly witnesses: ReadonlyMap<string, readonly string[]>;
  readonly fixtureTests: readonly string[];
  readonly priorTests: readonly string[];
  readonly sharedPreloadTests: readonly string[];
  readonly preloadGlobalTests: readonly string[];
  readonly unmatched: readonly string[];
  readonly uncertain: readonly string[];
  readonly broadReason?: string;
  /** Workspace manifest -> its changed top-level fields, for manifest changes selected by their readers only. */
  readonly manifestFields: ReadonlyMap<string, readonly string[]>;
  /** Typecheck-only tsconfig changes; their reader tests are selected, run `bun run typecheck` for the rest. */
  readonly tsconfigPaths: readonly string[];
}

export const selectAffectedTests = async (options: {
  readonly root?: string;
  readonly changed: readonly string[];
  readonly eligible?: readonly string[];
  readonly baseRef?: string;
}): Promise<Selection> => {
  const root = resolve(options.root ?? ROOT);
  const changed = sorted(new Set(options.changed.map((path) => relativePath(root, path))));
  const eligible = sorted(options.eligible ?? (await collectShardedTestFiles(root)));
  const packages = await loadWorkspacePackages(root);
  const config = await classifyConfigChanges({
    root,
    paths: changed.filter((path) => CONFIG.test(path)),
    packages,
    baseRef: options.baseRef,
  });
  let broadReason = config.broadPath ? "configuration or workspace mapping changed" : undefined;
  const files = await sourceFiles(root);
  for (const path of changed) if (SOURCE.test(path)) files.add(resolve(root, path));
  const preloads = await configuredPreloads(root, files, packages);
  const reverse = new Map<string, Set<string>>();
  const uses = new Map<string, ModuleEdgeUse[]>();
  const fixtureSources = new Map<string, string[]>();
  const resourcePaths = changed.filter((path) => !SOURCE.test(path) || fixtureApp(path));
  const priorEdges = new Set<string>();
  const uncertain = new Set<string>();
  if (preloads.error) {
    broadReason = `test preload configuration uncertain: ${preloads.error}`;
    uncertain.add(`test preload configuration: ${preloads.error}`);
  }
  const addEdge = (from: string, to: string, use: ModuleEdgeUse = { kind: "module" }): void => {
    const incoming = reverse.get(to) ?? new Set<string>();
    incoming.add(from);
    reverse.set(to, incoming);
    const key = `${from}\0${to}`;
    uses.set(key, [...(uses.get(key) ?? []), use]);
  };
  for (const test of eligible) {
    for (const preload of preloads.roots) addEdge(resolve(root, test), preload);
  }
  const sources = new Map<string, ts.SourceFile>();
  const importBase = (file: string, specifier: string): string | undefined =>
    specifier.startsWith(".")
      ? resolve(dirname(file), specifier)
      : resolveWorkspaceSpecifier(specifier, packages);
  const resolveImport = (file: string, specifier: string): string | undefined => {
    const target = importBase(file, specifier);
    return target && resolveFile(target, files);
  };
  const packageDirectories = [...packages.values()].map((entry) => entry.directory);
  // A test-side literal naming a source file means the test may run it in a
  // child process (`bun core/bin/lando.ts`, `bun -e`) or read it, which no
  // import shows. Production code reaches its spawned entries through imports.
  const entryReference = (file: string, value: string): string | undefined => {
    if (!SOURCE.test(value) || value.includes("://")) return undefined;
    // A template part such as `${repo}/core/bin/lando.ts` starts with a slash.
    const path = isAbsolute(value) ? value.replace(/^\/+/u, "") : value;
    const owner = packageDirectories.find((directory) => file.startsWith(`${directory}/`));
    for (const base of [dirname(file), root, ...(owner ? [owner] : [])]) {
      const target = resolve(base, path);
      if (target !== file && files.has(target)) return target;
    }
    return undefined;
  };
  const scan = (file: string, sourceText: string, prior = false): readonly string[] => {
    const source = parseSource(file, sourceText);
    const blindImports = blindManifestImports(source, (specifier) =>
      config.changedFields.get(importBase(file, specifier) ?? ""),
    );
    const repoPath = norm(relative(root, file));
    const testSource = /(?:^|\/)test\//u.test(repoPath);
    // Only test-side entry references and data files need literal scans.
    const scanReferences = !prior && (testSource || resourcePaths.length > 0);
    const literals = scanReferences
      ? scanLiterals(source).filter((literal) => !blindImports.has(literal.value))
      : [];
    const joined = scanReferences ? joinedLiterals(source) : [];
    for (const path of resourcePaths) {
      const manifest = config.manifestFields.has(path);
      const reads = (value: string): boolean =>
        referenceMatches(value, path, file, root) || (manifest && namesAnyManifest(repoPath, norm(value)));
      if (
        literals.some(
          ({ value, start }) =>
            reads(value) && (path !== "bun.lock" || !reservedPluginName(repoPath, source, start)),
        ) ||
        joined.some(reads)
      )
        fixtureSources.set(path, [...(fixtureSources.get(path) ?? []), file]);
    }
    const targets: string[] = [];
    if (!prior) sources.set(file, source);
    // Counting a specifier as a literal entry reference would erase name precision.
    if (testSource && !prior) {
      const specifiers = staticSpecifierStarts(source);
      for (const value of [
        ...literals.filter((literal) => !specifiers.has(literal.start)).map((literal) => literal.value),
        ...joined,
      ]) {
        const target = entryReference(file, norm(value));
        if (!target) continue;
        addEdge(file, target);
        targets.push(target);
      }
    }
    for (const line of literalDynamic(source))
      uncertain.add(`${norm(relative(root, file))}:${line}: computed import/require`);
    for (const edge of scanModuleEdgesFromSource(source)) {
      const specifier = edge.specifier;
      // An importer of a workspace export whose target changed depends on that manifest.
      const manifest = config.exportManifests.get(specifier);
      if (manifest) {
        addEdge(file, manifest);
        if (prior) priorEdges.add(`${file}\0${manifest}`);
      }
      const targetBase = importBase(file, specifier);
      if (!targetBase) {
        if (
          specifier.startsWith("@lando/") ||
          [...packages.keys()].some((name) => specifier === name || specifier.startsWith(`${name}/`))
        ) {
          uncertain.add(
            `${norm(relative(root, file))}:${edge.line}: unresolved workspace export ${specifier}`,
          );
        }
        continue;
      }
      const target = resolveFile(targetBase, files);
      if (target) {
        addEdge(file, target, edge.use);
        if (prior) priorEdges.add(`${file}\0${target}`);
        targets.push(target);
      } else if (!SOURCE.test(targetBase) && extname(targetBase) && existsSync(targetBase)) {
        // A data import (JSON, text, TOML) is a leaf: Bun loads it, nothing is scanned.
        if (blindImports.has(specifier)) continue;
        addEdge(file, targetBase);
        if (prior) priorEdges.add(`${file}\0${targetBase}`);
      } else
        uncertain.add(`${norm(relative(root, file))}:${edge.line}: unresolved local module ${specifier}`);
    }
    return targets;
  };
  const pending = [...eligible.map((path) => resolve(root, path)), ...preloads.roots];
  const scanned = new Set<string>();
  for (let index = 0; index < pending.length; index++) {
    const file = pending[index];
    if (!file || scanned.has(file) || !files.has(file)) continue;
    scanned.add(file);
    const blob = Bun.file(file);
    if (await blob.exists()) pending.push(...scan(file, await blob.text()));
  }
  // Actual imports can cross undeclared workspace boundaries (e.g. a
  // top-level scripts test or a lazy preload). Only runtime changes flow
  // through production modules to tests outside the package.
  for (const [path, owners] of config.dependencyOwners) {
    const runtimes = [...owners.runtime].map((owner) => `${owner}/`);
    const prefixes = [...owners.tests].map((owner) => `${owner}/`);
    for (const test of eligible) {
      if (prefixes.some((prefix) => test.startsWith(prefix)))
        addEdge(resolve(root, test), resolve(root, path));
    }
    if (!runtimes.length) continue;
    for (const file of scanned) {
      const repoPath = norm(relative(root, file));
      if (runtimes.some((prefix) => repoPath.startsWith(prefix))) addEdge(file, resolve(root, path));
    }
  }
  const priorSources = new Map<string, ts.SourceFile>();
  if (options.baseRef) {
    uncertain.add(
      "history: prior edges reconstructed only for supplied changed source paths; omitted rewritten importers may hide dependencies",
    );
    const mergeBase = await resolveMergeBase(root, options.baseRef, "HEAD");
    for (const path of changed.filter((path) => SOURCE.test(path))) {
      const content = await readFileAtCommit(root, mergeBase, path);
      if (content === undefined) continue;
      scan(resolve(root, path), content, true);
      priorSources.set(path, parseSource(path, content));
    }
  }
  const preloadModel = modelPreloads({ roots: preloads.roots, sources, resolveImport });
  for (const [from, to] of preloadModel.edges) addEdge(from, to);

  const witnesses = new Map<string, readonly string[]>();
  const matched = new Set<string>();
  const fixtureTests = new Set<string>();
  const priorTests = new Set<string>();
  const sharedPreloadTests = new Set<string>();
  const preloadGlobalTests = new Set<string>();
  const eligibleSet = new Set(eligible);
  const crosses = (witness: readonly string[], edges: ReadonlySet<string>): boolean =>
    witness.some((entry, index) => index > 0 && edges.has(`${entry}\0${witness[index - 1]}`));
  const graph = bindings.bindingGraph({ reverse, uses, sources, lazyImports: preloadModel.lazyImports });
  const rootState = async (path: string, file: string): Promise<bindings.Affected> => {
    const source = SOURCE.test(path) && Bun.file(file);
    const current = source && (await source.exists()) ? parseSource(file, await source.text()) : undefined;
    const baseKnown = options.baseRef !== undefined && SOURCE.test(path);
    return bindings.changedRoot([current, priorSources.get(path)], baseKnown);
  };
  for (const changedPath of changed) {
    const rootPath = resolve(root, changedPath);
    const reached = bindings.reachedModules(graph, {
      root: rootPath,
      state: await rootState(changedPath, rootPath),
      seeds: fixtureSources.get(changedPath) ?? [],
    });
    for (const [node, witness] of reached) {
      const path = norm(relative(root, node));
      if (!eligibleSet.has(path)) continue;
      matched.add(changedPath);
      if (witnesses.has(path)) continue;
      witnesses.set(
        path,
        witness.map((entry) => norm(relative(root, entry))),
      );
      const first = witness[1];
      if (first && !reverse.get(rootPath)?.has(first) && fixtureSources.get(changedPath)?.includes(first)) {
        fixtureTests.add(path);
      }
      if (crosses(witness, priorEdges)) priorTests.add(path);
      if (crosses(witness, preloadModel.globalEdges)) preloadGlobalTests.add(path);
      if (preloads.roots.includes(witness[witness.length - 2] ?? "")) sharedPreloadTests.add(path);
    }
  }
  // Tests that read tsconfigs as data observe a typecheck-only change even
  // when no literal names the exact file (globs, directory walks).
  const TSCONFIG_READER_TESTS = [
    "core/test/build/tsconfig-paths.test.ts",
    "core/test/build/tsconfig-test-graph.test.ts",
    "core/test/build/typecheck-coverage.test.ts",
    "core/test/build/landofile-package-seam.test.ts",
    "core/test/build/typescript-toolchain.test.ts",
  ];
  for (const path of config.tsconfigPaths) {
    matched.add(path);
    for (const test of TSCONFIG_READER_TESTS)
      if (eligibleSet.has(test) && !witnesses.has(test)) witnesses.set(test, [path, test]);
  }
  if (broadReason) {
    const trigger = preloads.error ? "bunfig.toml" : (config.broadPath ?? "bunfig.toml");
    for (const test of eligible) witnesses.set(test, [trigger, test]);
    fixtureTests.clear();
    priorTests.clear();
    sharedPreloadTests.clear();
    preloadGlobalTests.clear();
  }
  const unmatched = broadReason ? [] : changed.filter((path) => !matched.has(path));
  return {
    changed,
    eligibleCount: eligible.length,
    selected: sorted(witnesses.keys()),
    witnesses,
    fixtureTests: sorted(fixtureTests),
    priorTests: sorted(priorTests),
    sharedPreloadTests: sorted(sharedPreloadTests),
    preloadGlobalTests: sorted(preloadGlobalTests),
    unmatched,
    uncertain: sorted(uncertain),
    manifestFields: config.manifestFields,
    tsconfigPaths: config.tsconfigPaths,
    ...(broadReason ? { broadReason } : {}),
  };
};
