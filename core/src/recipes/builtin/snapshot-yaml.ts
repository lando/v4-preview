import type { RecipeSnapshot } from "@lando/sdk/schema";
import {
  YamlScalarSyntaxError,
  decimalNumberText,
  quoteYamlScalar,
  resolveYamlPlainKey,
} from "@lando/sdk/yaml";

const scalarYaml = (value: unknown): string => {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      if (!value.isWellFormed())
        throw new TypeError("Recipe snapshot YAML strings must contain well-formed UTF-16.");
      return quoteYamlScalar(value);
    case "boolean":
      return String(value);
    case "number":
      return decimalNumberText(value);
    default:
      throw new Error("Recipe snapshot YAML requires JSON-compatible values.");
  }
};

const valueLines = (value: unknown, prefix: string, indent: number): readonly string[] => {
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${prefix} []`];
    return [
      prefix,
      ...value.flatMap((item: unknown) => {
        const marker = `${" ".repeat(indent)}-`;
        if (Array.isArray(item) && item.length > 0) {
          throw new Error(
            "Recipe snapshot YAML cannot represent a nonempty array directly inside a sequence.",
          );
        }
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
          const entries = Object.entries(item);
          const first = entries[0];
          if (first === undefined || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(first[0])) {
            throw new Error(
              "Recipe snapshot YAML sequence maps require a first key starting with a letter or underscore; empty maps are unsupported.",
            );
          }
          return entries.flatMap(([key, child], index) =>
            mapEntryLines(key, child, index === 0 ? `${marker} ` : " ".repeat(indent + 2)),
          );
        }
        return valueLines(item, marker, indent + 2);
      }),
    ];
  }
  if (value !== null && typeof value === "object") {
    return [
      prefix,
      ...Object.entries(value).flatMap(([key, child]) => mapEntryLines(key, child, " ".repeat(indent))),
    ];
  }
  return [`${prefix} ${scalarYaml(value)}`];
};

const readsAsWritten = (key: string): boolean => {
  try {
    resolveYamlPlainKey(key);
    return true;
  } catch (error) {
    if (!(error instanceof YamlScalarSyntaxError)) throw error;
    return false;
  }
};

const mapEntryLines = (key: string, value: unknown, prefix: string): readonly string[] => {
  if (!/^[A-Za-z0-9_-]+$/.test(key) || key === "__proto__" || !readsAsWritten(key)) {
    throw new Error(`Invalid recipe snapshot YAML key: ${key}`);
  }
  return valueLines(value, `${prefix}${key}:`, prefix.length + 2);
};

export const recipeSnapshotYaml = (snapshot: RecipeSnapshot): string =>
  valueLines(snapshot, "snapshot:", 2).join("\n");
