import { realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { LandofileParseError, LandofileSandboxError } from "@lando/sdk/errors";
import { Context, Effect } from "effect";
import { AUTHOR_LIMITS, type AuthorEdge } from "./author-closure-protocol.ts";
import {
  type AuthorImport,
  isAuthorImportTerminal,
  isNativeModule,
  isScriptModule,
  resolveAuthorImport,
  scanAuthorImports,
} from "./author-imports.ts";

const violation = (importer: string, specifier: string, reason: string): LandofileSandboxError =>
  new LandofileSandboxError({
    message: `Cannot use '${specifier}' from ${importer} in the copied app: ${reason}.`,
    filePath: importer,
    violation: reason,
    remediation: "Keep author imports inside the copied app and use portable installed JavaScript packages.",
  });

const physicalWithin = async (
  root: string,
  path: string,
  entry: Pick<AuthorEdge, "importer" | "specifier">,
) => {
  const physical = await realpath(path);
  if (!isPathWithin(root, physical)) {
    throw violation(entry.importer, entry.specifier, "module resolves outside the copied app");
  }
  if (isNativeModule(physical))
    throw violation(entry.importer, entry.specifier, "native addons are not portable");
  return physical;
};

const resolveCopiedImport = async (root: string, importer: string, entry: AuthorImport): Promise<string> => {
  let resolved: string;
  try {
    resolved = resolveAuthorImport(importer, entry);
  } catch {
    throw new LandofileParseError({
      message: `Cannot resolve '${entry.specifier}' from ${importer} in the copied app.`,
      filePath: importer,
      line: undefined,
      column: undefined,
      remediation:
        "Use a project-local installed package or a relative project import. A full fork does not install packages.",
    });
  }
  return physicalWithin(root, resolved, { ...entry, importer });
};

const hostSpecifiers = async (): Promise<ReadonlySet<string>> => {
  const { hostModules } = await import("./host-module-table.ts");
  return new Set(Object.keys(hostModules));
};

export const assertContainedImports = async (input: {
  readonly appRoot: string;
  readonly filePath: string;
  readonly content: string;
  readonly scanOnly?: true;
}): Promise<void> => {
  const root = await realpath(input.appRoot);
  const host = await hostSpecifiers();
  const seen = new Set([input.filePath]);
  const visit = async (filePath: string, content: string): Promise<void> => {
    for (const entry of scanAuthorImports(filePath, content, input.scanOnly === true)) {
      if (isAuthorImportTerminal(entry.specifier, host)) continue;
      const physical = await resolveCopiedImport(root, filePath, entry);
      if (seen.has(physical)) continue;
      seen.add(physical);
      if (isScriptModule(physical)) await visit(physical, await Bun.file(physical).text());
    }
  };
  await visit(input.filePath, input.content);
};

interface CopiedAuthorEdges {
  readonly root: string;
  readonly edges: readonly AuthorEdge[];
  readonly tsLayers: readonly string[];
}

const managedCoordinate = async (root: string, canonical: string, path: string, edge: AuthorEdge) => {
  if (!isPathWithin(root, path)) {
    throw violation(edge.importer, edge.specifier, "expected a physical managed module path");
  }
  const physical = await physicalWithin(canonical, path, edge);
  if (physical !== resolve(canonical, relative(root, path))) {
    throw violation(edge.importer, edge.specifier, "expected a physical managed module path");
  }
  return physical;
};

const importKey = ({ mode, specifier }: AuthorImport) => `${mode}\0${specifier}`;

const verifyImportInventory = async (
  scripts: ReadonlyMap<string, ReadonlySet<string>>,
  host: ReadonlySet<string>,
) => {
  let remaining = AUTHOR_LIMITS["bytes read"];
  for (const [script, expected] of scripts) {
    const changed = (specifier: string) =>
      violation(script, specifier, "the copied dependency graph changed");
    const cap = Math.min(remaining, AUTHOR_LIMITS["bytes per input"]);
    const file = Bun.file(script);
    if (file.size > cap) throw changed(script);
    const bytes = await file.slice(0, cap + 1).bytes();
    if (bytes.length > cap) throw changed(script);
    remaining -= bytes.length;
    const imports = scanAuthorImports(script, new TextDecoder().decode(bytes));
    const actual = new Set<string>();
    for (const entry of imports) {
      if (isAuthorImportTerminal(entry.specifier, host)) continue;
      const key = importKey(entry);
      if (!expected.has(key)) throw changed(entry.specifier);
      actual.add(key);
    }
    if (actual.size !== expected.size) throw changed(script);
  }
};

const replay = async ({ root, edges, tsLayers }: CopiedAuthorEdges) => {
  const canonical = await realpath(root);
  const host = await hostSpecifiers();
  const physicalImporters = new Map<string, string>();
  const layers = new Map<string, string>();
  const scripts = new Map<string, Set<string>>();
  const importsFor = (file: string) => {
    const existing = scripts.get(file);
    if (existing !== undefined) return existing;
    const entries = new Set<string>();
    scripts.set(file, entries);
    return entries;
  };
  for (const layer of tsLayers) {
    if (!isPathWithin(root, layer)) throw violation(layer, layer, "expected a managed Landofile layer");
    const physical = await physicalWithin(canonical, layer, { importer: layer, specifier: layer });
    layers.set(resolve(canonical, relative(root, layer)), physical);
    importsFor(physical);
  }
  for (const edge of edges) {
    if (isAuthorImportTerminal(edge.specifier, host)) {
      throw violation(edge.importer, edge.specifier, "expected an on-disk edge for a host-provided module");
    }
    let importer = physicalImporters.get(edge.importer);
    if (importer === undefined) {
      importer = await managedCoordinate(root, canonical, edge.importer, edge);
      physicalImporters.set(edge.importer, importer);
    }
    const expected = await managedCoordinate(root, canonical, edge.target, edge);
    const resolved = await resolveCopiedImport(canonical, importer, edge);
    if (resolved !== expected) {
      throw violation(importer, edge.specifier, "managed resolution differs from the source dependency");
    }
    importsFor(importer).add(importKey(edge));
    if (isScriptModule(expected)) importsFor(expected);
  }
  // Re-scan only admitted scripts. The copied bytes may have changed after the transfer event.
  await verifyImportInventory(scripts, host);
  return { root: canonical, layers };
};

const VerifiedAuthorLayers = Context.Reference<
  { readonly root: string; readonly layers: ReadonlyMap<string, string> } | undefined
>("@lando/landofile/VerifiedAuthorLayers", { defaultValue: () => undefined });

export const layerHasVerifiedEdges = (
  input: { readonly appRoot: string; readonly filePath: string },
  physical: string,
) =>
  Effect.map(
    VerifiedAuthorLayers,
    (verified) => verified?.root === input.appRoot && verified.layers.get(input.filePath) === physical,
  );

export const withVerifiedAuthorEdges = <A, E, R>(input: CopiedAuthorEdges, compile: Effect.Effect<A, E, R>) =>
  Effect.tryPromise({
    try: () => replay(input),
    catch: (cause) =>
      cause instanceof LandofileParseError || cause instanceof LandofileSandboxError
        ? cause
        : violation(input.root, input.root, "could not verify a managed dependency path"),
  }).pipe(Effect.flatMap((verified) => compile.pipe(Effect.provideService(VerifiedAuthorLayers, verified))));
