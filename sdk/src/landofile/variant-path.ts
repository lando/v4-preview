import { isPlainRecord } from "./record.ts";

type Path = readonly (string | number)[];

/** Only policy is relative to config. A site's identity always uses the original path. */
export const landofilePolicyPath = (path: Path): Path =>
  path[0] === "variants" && typeof path[1] === "number" && path[2] === "config" ? path.slice(3) : path;

export const variantConfigAt = (document: unknown, index: number): unknown => {
  const entry: unknown =
    isPlainRecord(document) && Array.isArray(document.variants) ? document.variants[index] : undefined;
  return isPlainRecord(entry) ? entry.config : undefined;
};

export const VARIANT_EXCLUDED_FIELDS = [
  "name",
  "runtime",
  "lando",
  "recipe",
  "includes",
  "include",
  "toolingIncludes",
  "variants",
] as const;
