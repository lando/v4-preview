import { quoteYamlScalar, yamlMappingKeyText } from "@lando/sdk/yaml";

const indent = (depth: number): string => "  ".repeat(depth);

const emitValue = (value: unknown, depth: number): string => {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") return quoteYamlScalar(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value
      .map((item) => {
        const child = emitValue(item, depth + 1);
        return child.includes("\n")
          ? `${indent(depth)}-\n${child
              .split("\n")
              .map((line) => `${indent(depth + 1)}${line}`)
              .join("\n")}`
          : `${indent(depth)}- ${child}`;
      })
      .join("\n");
  }
  if (typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    return entries
      .map(([key, child]) => {
        const rendered = emitValue(child, depth + 1);
        const nested =
          child !== null &&
          typeof child === "object" &&
          (Array.isArray(child) ? child.length > 0 : Object.keys(child).length > 0);
        return nested || rendered.includes("\n")
          ? `${indent(depth)}${yamlMappingKeyText(key, indent(depth))}:\n${rendered}`
          : `${indent(depth)}${yamlMappingKeyText(key, indent(depth))}: ${rendered}`;
      })
      .join("\n");
  }
  return quoteYamlScalar(String(value));
};

const nest = (tree: unknown, segments: readonly string[], value: unknown): unknown => {
  const [head, ...rest] = segments;
  if (head === undefined) return value;
  const current = tree !== null && typeof tree === "object" && !Array.isArray(tree) ? tree : {};
  return { ...current, [head]: nest((current as Record<string, unknown>)[head], rest, value) };
};

export const yamlSnippetForServiceChanges = (
  services: ReadonlyArray<{
    readonly name: string;
    readonly changes: ReadonlyArray<{
      readonly path: string;
      readonly op?: "set" | "unset" | "append";
      readonly value?: unknown;
    }>;
  }>,
): string => {
  let tree: unknown = {};
  const removals: string[] = [];
  for (const { name, changes } of services) {
    for (const change of changes) {
      const segments = ["services", name, ...change.path.split(".").filter((segment) => segment.length > 0)];
      if (change.op === "unset") {
        removals.push(`Remove ${segments.join(".")}`);
        continue;
      }
      const value = change.op === "append" ? [change.value] : change.value;
      tree = nest(tree, segments, value);
    }
  }
  const yaml =
    typeof tree === "object" && tree !== null && !Array.isArray(tree) && Object.keys(tree).length === 0
      ? ""
      : emitValue(tree, 0).trimEnd();
  return [...removals, yaml].filter((part) => part.length > 0).join("\n");
};
