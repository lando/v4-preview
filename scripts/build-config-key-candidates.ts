import { resolve } from "node:path";
import { describeConfigKey } from "@lando/engine/config-write/key-schema";
import {
  type ValidationIssuePath,
  formatValidationIssuePath,
  parseValidationIssuePath,
} from "@lando/sdk/schema";
import { Effect, type JsonSchema } from "effect";
import type { ConfigKeyBranch, ConfigKeyEntry } from "../core/src/cli/generated/config-key-candidates.ts";
import { type SchemaNode, conjuncts, schemaNode } from "../sdk/src/schema/config-key-navigation.ts";
import { writeFormattedOutput } from "./_codegen-output.ts";

const output = resolve(import.meta.dirname, "../core/src/cli/generated/config-key-candidates.ts");

// Shapes on the same level: never cross into properties or items until describe selects that path.
function* shapes(document: JsonSchema.JsonSchema, node: SchemaNode): Iterable<JsonSchema.JsonSchema> {
  for (const part of conjuncts(document, node)) {
    if (typeof part === "boolean") continue;
    yield part;
    for (const union of [part.anyOf, part.oneOf]) {
      if (!Array.isArray(union)) continue;
      for (const arm of union) {
        const child = schemaNode(arm);
        if (child !== undefined) yield* shapes(document, child);
      }
    }
  }
}

class ConfigKeyProjectionError extends Error {
  override readonly name = "ConfigKeyProjectionError";
}

const project = (
  document: "installation" | "app",
  path: ValidationIssuePath,
  ancestors: ReadonlySet<string> = new Set(),
): ConfigKeyBranch | undefined => {
  const key = formatValidationIssuePath(path);
  const described = Effect.runSync(describeConfigKey(document, key));
  const schema = schemaNode(described.schema);
  if (typeof schema !== "object") return undefined;
  const signature = JSON.stringify(schema);
  if (ancestors.has(signature)) return undefined;
  const nextAncestors = new Set([...ancestors, signature]);
  const parts = [...shapes(schema, schema)];
  const keys = described.keys?.map((child): ConfigKeyEntry => {
    const childPath = parseValidationIssuePath(child.key);
    const segment = childPath?.at(-1);
    if (childPath === undefined || typeof segment !== "string")
      throw new ConfigKeyProjectionError(`Expected a fixed config key at ${child.key}.`);
    const description = (child.description ?? child.summary).replace(/\s+/gu, " ").trim();
    const branch = project(document, childPath, nextAncestors);
    return branch === undefined ? [segment, description] : [segment, description, branch];
  });
  const tupleSize = Math.max(
    0,
    ...parts.map((part) => (Array.isArray(part.prefixItems) ? part.prefixItems.length : 0)),
  );
  const tuple = Array.from(
    { length: tupleSize },
    (_, index) => project(document, [...path, index], nextAncestors) ?? null,
  );
  const items = parts.some((part) => part.items !== undefined && part.items !== false)
    ? project(document, [...path, tupleSize], nextAncestors)
    : undefined;
  const dynamic = parts.some((part) => {
    const patterns = schemaNode(part.patternProperties);
    return (
      (part.additionalProperties !== undefined && part.additionalProperties !== false) ||
      (typeof patterns === "object" && Object.keys(patterns).length > 0)
    );
  });
  const wildcard = ((): ConfigKeyBranch["wildcard"] => {
    if (!dynamic) return undefined;
    if (key !== "services") return true;
    const pattern = parts
      .map((part) => {
        const names = schemaNode(part.propertyNames);
        return typeof names === "object" ? names.pattern : undefined;
      })
      .find((value): value is string => typeof value === "string");
    // `web` is only used to inspect the service value schema, never emitted as a key.
    const branch = project(document, ["services", "web"], nextAncestors);
    if (pattern === undefined || branch === undefined)
      throw new ConfigKeyProjectionError("Expected an indexed service schema with named keys.");
    return { pattern, branch };
  })();
  if (
    keys === undefined &&
    wildcard === undefined &&
    items === undefined &&
    tuple.every((entry) => entry === null)
  )
    return undefined;
  return {
    ...(keys === undefined ? {} : { keys }),
    ...(wildcard === undefined ? {} : { wildcard }),
    ...(items === undefined ? {} : { items }),
    ...(tupleSize === 0 ? {} : { tuple }),
  };
};

if (import.meta.main) {
  const definitions = new Map<string, string>();
  const reference = (branch: ConfigKeyBranch | undefined): string => {
    if (branch === undefined) throw new ConfigKeyProjectionError("Expected a config key branch.");
    const fields = [];
    if (branch.keys !== undefined) {
      const entries = branch.keys.map(
        ([segment, description, child]) =>
          `[${JSON.stringify(segment)},${JSON.stringify(description)}${child === undefined ? "" : `,${reference(child)}`}]`,
      );
      fields.push(`keys:[${entries.join(",")}]`);
    }
    if (branch.wildcard === true) fields.push("wildcard:true");
    else if (branch.wildcard !== undefined) {
      const { pattern, branch: child } = branch.wildcard;
      fields.push(`wildcard:{pattern:${JSON.stringify(pattern)},branch:${reference(child)}}`);
    }
    if (branch.items !== undefined) fields.push(`items:${reference(branch.items)}`);
    if (branch.tuple !== undefined)
      fields.push(
        `tuple:[${branch.tuple.map((item) => (item === null ? "null" : reference(item))).join(",")}]`,
      );
    const expression = `{${fields.join(",")}}`;
    const existing = definitions.get(expression);
    if (existing !== undefined) return existing;
    const name = `branch${definitions.size}`;
    definitions.set(expression, name);
    return name;
  };
  const installation = reference(project("installation", []));
  const landofile = reference(project("app", []));
  await writeFormattedOutput(
    output,
    [
      "/**\n * **GENERATED FILE** — do not edit by hand.\n *\n * Regenerate via `bun run codegen:config-key-candidates`.\n */",
      "export type ConfigKeyEntry = readonly [segment: string, description: string, branch?: ConfigKeyBranch];",
      `export type ConfigKeyBranch = {
      readonly keys?: readonly ConfigKeyEntry[];
      readonly wildcard?: true | { readonly pattern: string; readonly branch: ConfigKeyBranch };
      readonly items?: ConfigKeyBranch;
      readonly tuple?: readonly (ConfigKeyBranch | null)[];
    };`,
      ...Array.from(definitions, ([expression, name]) => `const ${name}: ConfigKeyBranch = ${expression};`),
      `export const INSTALLATION_CONFIG_KEYS = ${installation};`,
      `export const LANDOFILE_CONFIG_KEYS = ${landofile};`,
    ].join("\n"),
  );
}
