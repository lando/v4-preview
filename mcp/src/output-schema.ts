import {
  CheckResult,
  type JsonSchemaName,
  LandofileShape,
  PreviewedSecret,
  ServiceInfo,
  StartedService,
  getJsonSchema,
} from "@lando/sdk/schema";
import { Predicate, Schema } from "effect";
import * as AST from "effect/SchemaAST";

type JsonRecord = { readonly [key: string]: unknown };

const DEFINITION_REF = "#/$defs/";

const definitionsOf = (schema: JsonRecord): JsonRecord =>
  Predicate.isObject(schema.$defs) ? schema.$defs : {};

const withoutRef = (node: JsonRecord): JsonRecord =>
  Object.fromEntries(Object.entries(node).filter(([key]) => key !== "$ref"));

/** Follow one local `$ref`, keeping sibling keywords; undefined when it is unresolved or already visited. */
const resolveRef = (
  node: JsonRecord,
  definitions: JsonRecord,
  seen: readonly string[],
): { readonly name: string; readonly node: JsonRecord } | undefined => {
  if (typeof node.$ref !== "string" || !node.$ref.startsWith(DEFINITION_REF)) return undefined;
  const name = node.$ref.slice(DEFINITION_REF.length);
  const target = definitions[name];
  if (target === undefined || seen.includes(name)) return undefined;
  return { name, node: { ...(Predicate.isObject(target) ? target : {}), ...withoutRef(node) } };
};

// Compare the complete subtree, including referenced definitions, before naming a
// resource. A matching title or $ref name alone does not establish schema identity.
const fingerprint = (node: unknown, definitions: JsonRecord, seen: readonly string[] = []): string => {
  if (Array.isArray(node)) return `[${node.map((item) => fingerprint(item, definitions, seen)).join(",")}]`;
  if (!Predicate.isObject(node)) return JSON.stringify(node);
  const resolved = resolveRef(node, definitions, seen);
  if (resolved !== undefined) return fingerprint(resolved.node, definitions, [...seen, resolved.name]);
  return `{${Object.keys(node)
    .filter((key) => key !== "$schema" && key !== "$defs")
    .sort()
    .map((key) => `${JSON.stringify(key)}:${fingerprint(node[key] ?? null, definitions, seen)}`)
    .join(",")}}`;
};

const sortedKeys = (keys: ReadonlyArray<PropertyKey>): string => keys.map(String).sort().join("\0");

const propertyKeys = (node: JsonRecord): string =>
  Predicate.isObject(node.properties) ? sortedKeys(Object.keys(node.properties)) : "";

interface ResourceCandidate {
  readonly name: JsonSchemaName;
  readonly keys: string;
  readonly fingerprint: () => string;
}

// Key sets come from the schema AST so JSON Schema is generated only for a candidate whose keys match.
const RESOURCES = {
  ServiceInfo,
  LandofileShape,
  StartedService,
  CheckResult,
  PreviewedSecret,
} satisfies Partial<Record<JsonSchemaName, Schema.Top>>;

let candidates: ReadonlyArray<ResourceCandidate> | undefined;
const resourceCandidates = (): ReadonlyArray<ResourceCandidate> => {
  candidates ??= (Object.keys(RESOURCES) as ReadonlyArray<keyof typeof RESOURCES>).map((name) => {
    const ast = RESOURCES[name].ast;
    let cached: string | undefined;
    return {
      name,
      keys: AST.isObjects(ast) ? sortedKeys(ast.propertySignatures.map((signature) => signature.name)) : "",
      fingerprint: () => {
        if (cached === undefined) {
          const schema: unknown = getJsonSchema(name);
          const root = Predicate.isObject(schema) ? schema : {};
          cached = fingerprint(root, definitionsOf(root));
        }
        return cached;
      },
    };
  });
  return candidates;
};

// Cheap key-set check first; full fingerprints are built only for a candidate with the same keys.
const resourceFor = (node: JsonRecord, definitions: JsonRecord): JsonSchemaName | undefined => {
  const keys = propertyKeys(node);
  if (keys === "") return undefined;
  const matches = resourceCandidates().filter((candidate) => candidate.keys === keys);
  if (matches.length === 0) return undefined;
  const identity = fingerprint(node, definitions);
  return matches.find((candidate) => candidate.fingerprint() === identity)?.name;
};

const ENVELOPE_WRAPPER_KEYS = new Set(["apiVersion", "command", "ok", "error", "warnings", "deprecations"]);

/** Keep a description that union branches share only on the first branch that carries it. */
const withoutRepeatedDescriptions = (branches: readonly unknown[]): readonly unknown[] => {
  const shown = new Set<string>();
  return branches.map((branch) => {
    if (!Predicate.isObject(branch) || !Predicate.isObject(branch.properties)) return branch;
    const properties = Object.entries(branch.properties).map(([key, property]) => {
      if (!Predicate.isObject(property) || property.description === undefined) return [key, property];
      const identity = JSON.stringify([key, property]);
      if (!shown.has(identity)) {
        shown.add(identity);
        return [key, property];
      }
      return [key, Object.fromEntries(Object.entries(property).filter(([field]) => field !== "description"))];
    });
    return { ...branch, properties: Object.fromEntries(properties) };
  });
};

/** A widening projection: retain first-level shape, never constrain summarized contents. */
export const compactOutputSchema = (schema: Schema.JsonObject): Schema.JsonObject => {
  const definitions = definitionsOf(schema);
  const project = (
    value: unknown,
    depth: number,
    seen: readonly string[] = [],
    omitDescription = false,
  ): unknown => {
    if (!Predicate.isObject(value)) return value;
    if (typeof value.$ref === "string") {
      const resolved = resolveRef(value, definitions, seen);
      // An unresolved/recursive reference must widen, not leave a dangling ref.
      if (resolved === undefined) return {};
      return project(resolved.node, depth, [...seen, resolved.name], omitDescription);
    }
    const projected: Record<string, unknown> = {};
    for (const key of ["type", "enum", "const", "description"] as const) {
      if (key === "description" && omitDescription) continue;
      if (value[key] !== undefined) projected[key] = value[key];
    }
    // anyOf remains inclusive when its branches widen. oneOf cannot safely do so.
    const branches = Array.isArray(value.anyOf) ? value.anyOf : value.oneOf;
    if (Array.isArray(branches))
      projected.anyOf = withoutRepeatedDescriptions(
        branches.map((branch) => project(branch, Math.max(depth, 1), seen)),
      );
    if (value.type === "array" && value.items !== undefined && !Array.isArray(value.items)) {
      projected.items = project(value.items, depth, seen);
    }
    if (value.type === "object" || Predicate.isObject(value.properties)) {
      if (depth > 0 && Predicate.isObject(value.properties)) {
        projected.properties = Object.fromEntries(
          Object.entries(value.properties)
            .filter(([key]) => depth !== 2 || key !== "trace")
            .map(([key, property]) => [
              key,
              project(property, depth - 1, seen, depth === 2 && ENVELOPE_WRAPPER_KEYS.has(key)),
            ]),
        );
        if (Array.isArray(value.required))
          projected.required = value.required.filter((key) => depth !== 2 || key !== "trace");
      } else {
        const resource = resourceFor(value, definitions);
        if (resource !== undefined) {
          const link = `Full JSON Schema: read MCP resource lando://schemas/${resource}`;
          projected.description =
            typeof value.description === "string" ? `${value.description} ${link}` : link;
        }
      }
    }
    return projected;
  };
  const projected = project(schema, 2);
  // Every tool repeats these four capture annotations in its envelope.
  if (Predicate.isObject(projected) && Predicate.isObject(projected.properties)) {
    const captureNodes = [
      [[], "output"],
      [["output", "properties"], "chunks"],
      [["output", "properties", "chunks"], "items"],
      [["output", "properties"], "truncated"],
    ] as const;
    for (const [path, key] of captureNodes) {
      let parent: unknown = projected.properties;
      for (const part of path) parent = Predicate.isObject(parent) ? parent[part] : undefined;
      if (!Predicate.isObject(parent)) continue;
      const node = parent[key];
      if (
        Predicate.isObject(node) &&
        typeof node.description === "string" &&
        !node.description.includes("lando://schemas/")
      ) {
        parent[key] = Object.fromEntries(Object.entries(node).filter(([field]) => field !== "description"));
      }
    }
  }
  // Dispatch constructs envelopes without trace; this only changes discovery.
  return Schema.decodeUnknownSync(Schema.JsonObject)(projected);
};
