import { isLandofileOverride, isLandofileReset, isPlainRecord } from "@lando/sdk/landofile";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import type { SourceDocument } from "./provenance.ts";
import { detectTemplateDirective } from "./template-render.ts";

export const isLocalAuthoredYaml = (source: SourceDocument): boolean =>
  source.form === "yaml" &&
  (source.include === undefined ||
    (source.include.location === "app" && source.include.kind !== "compose")) &&
  detectTemplateDirective(source.content) === undefined;

export const unwrapAuthoredValue = (value: unknown): unknown => {
  if (isLandofileReset(value)) return undefined;
  return isLandofileOverride(value) ? unwrapAuthoredValue(value.value) : value;
};

/** The keyed or indexed children of an unwrapped map or list. */
export const authoredEntries = (value: unknown): readonly [string | number, unknown][] =>
  Array.isArray(value) ? [...value.entries()] : isPlainRecord(value) ? Object.entries(value) : [];

type NamedLiteral = { readonly path: ValidationIssuePath; readonly name: string; readonly value: string };

export function* authoredStrings(
  node: unknown,
  path: ValidationIssuePath = [],
): Generator<{ readonly path: ValidationIssuePath; readonly value: string }> {
  const value = unwrapAuthoredValue(node);
  if (typeof value === "string") yield { path, value };
  else for (const [key, child] of authoredEntries(value)) yield* authoredStrings(child, [...path, key]);
}

export function* authoredNamedLiterals(
  node: unknown,
  matches: (path: ValidationIssuePath) => boolean,
  path: ValidationIssuePath = [],
): Generator<NamedLiteral> {
  for (const [key, child] of authoredEntries(unwrapAuthoredValue(node))) {
    const childPath = [...path, key];
    if (!matches(childPath)) {
      yield* authoredNamedLiterals(child, matches, childPath);
      continue;
    }
    const leaf = unwrapAuthoredValue(child);
    if (typeof key === "string" && (typeof leaf === "string" || typeof leaf === "number"))
      yield { path: childPath, name: key, value: String(leaf) };
    else if (typeof key === "number" && typeof leaf === "string") {
      const equals = leaf.indexOf("=");
      if (equals > 0) yield { path: childPath, name: leaf.slice(0, equals), value: leaf.slice(equals + 1) };
    }
  }
}
