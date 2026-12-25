import { dirname, isAbsolute } from "node:path";
import { isPathWithin } from "@lando/paths";
import { canonicalAuthorPath } from "./author-closure-observations.ts";
import { type AuthorEdge, DiscoveryRefusal, checkAuthorLimit } from "./author-closure-protocol.ts";
import { configProperty } from "./author-dependency-inputs.ts";
import { portableRelative } from "./author-dependency-layout.ts";
import { resolveAuthorImport } from "./author-imports.ts";

export const inPackageScope = (manifest: string | undefined, target: string): boolean => {
  if (manifest === undefined) return false;
  const root = dirname(manifest);
  return isPathWithin(root, target) && !portableRelative(root, target).split("/").includes("node_modules");
};

export const isSelfReference = (manifest: unknown, specifier: string): boolean => {
  const name = configProperty(manifest, "name");
  return (
    configProperty(manifest, "exports") !== undefined &&
    typeof name === "string" &&
    (specifier === name || specifier.startsWith(`${name}/`))
  );
};

const packageImportBindings = function* (imports: object, specifier: string) {
  if (Object.hasOwn(imports, specifier)) {
    yield { value: configProperty(imports, specifier), wildcard: undefined };
    return;
  }
  for (const key of Object.keys(imports)) {
    const star = key.indexOf("*");
    if (star < 0) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
      yield {
        value: configProperty(imports, key),
        wildcard: specifier.slice(prefix.length, specifier.length - suffix.length),
      };
    }
  }
};

// Native resolution already chose the target. Metadata here only recovers the
// bare lookup coordinate; it does not choose an exports/imports condition.
export const packageImportName = (manifest: unknown, edge: AuthorEdge): string => {
  const imports = configProperty(manifest, "imports");
  const matching = new Set<string>();
  let candidates = 0;
  const visit = (value: unknown, wildcard: string | undefined, depth: number): void => {
    checkAuthorLimit("traversal levels", depth, edge);
    checkAuthorLimit("literal edges", ++candidates, edge);
    if (typeof value === "object" && value !== null) {
      for (const key of Object.keys(value)) visit(configProperty(value, key), wildcard, depth + 1);
    }
    if (typeof value !== "string") return;
    const specifier = wildcard === undefined ? value : value.replaceAll("*", wildcard);
    if (specifier.startsWith(".") || specifier.startsWith("#") || isAbsolute(specifier)) return;
    try {
      const resolved = resolveAuthorImport(edge.importer, { specifier, mode: edge.mode });
      if (isAbsolute(resolved) && canonicalAuthorPath(resolved) === edge.target) matching.add(specifier);
    } catch {
      // A branch not used by native resolution need not be installed.
      return;
    }
  };
  if (typeof imports === "object" && imports !== null) {
    for (const { value, wildcard } of packageImportBindings(imports, edge.specifier))
      visit(value, wildcard, 1);
  }
  const [match] = matching;
  if (matching.size === 1 && match !== undefined) return match;
  throw new DiscoveryRefusal({ ...edge, reason: "layout", path: edge.target });
};
