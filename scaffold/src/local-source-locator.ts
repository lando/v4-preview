import { isAbsolute, sep } from "node:path";

/**
 * The local/bare subset of the source-locator grammar. A bare name is not a
 * resolved builtin: the catalog will eventually decide which source owns it.
 */
export type LocalSourceLocator =
  | { readonly kind: "bare"; readonly name: string }
  | { readonly kind: "local"; readonly path: string };

export const isHomeRelativeSource = (input: string): boolean =>
  input.startsWith("~/") || input.startsWith(`~${sep}`);

/**
 * Classify syntax without touching the filesystem or expanding a path. An
 * unmatched input is left to the other locator grammars, not treated as local.
 */
export function parseLocalSourceLocator(input: string): LocalSourceLocator | undefined {
  // A colon in a non-absolute Windows spelling may designate a scheme or SCP locator.
  const windowsRelative = sep === "\\" && input.includes(sep) && !input.includes(":");
  if (
    input.startsWith("./") ||
    input.startsWith("../") ||
    input.startsWith("/") ||
    isHomeRelativeSource(input) ||
    isAbsolute(input) ||
    windowsRelative
  ) {
    return { kind: "local", path: input };
  }
  if (/^[a-z0-9][a-z0-9-]*$/u.test(input)) return { kind: "bare", name: input };
  return undefined;
}

/** Format a parsed locator without normalizing its authored spelling. */
export function formatLocalSourceLocator(locator: LocalSourceLocator): string {
  return locator.kind === "bare" ? locator.name : locator.path;
}
