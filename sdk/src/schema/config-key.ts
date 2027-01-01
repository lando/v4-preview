import { type JsonSchema, Result, Schema } from "effect";
import {
  type SchemaNode,
  conjoin,
  conjuncts,
  fixedKeys,
  primaryDescription,
  schemaChild,
} from "./config-key-navigation.ts";
import { projectKeySchema } from "./config-key-projection.ts";
import { schemaSummary } from "./config-key-summary.ts";
import { type ValidationIssuePath, formatValidationIssuePath } from "./validation-issue.ts";
import { suggestionForUnknownKey } from "./validation-key-suggestion.ts";

// ============================================================================
// Schema-derived config key documentation
// ============================================================================

export const ConfigAffectedPaths = Schema.Array(Schema.String).annotate({
  description:
    "Effective locations changed in the authored document, as round-trippable config selectors. Empty for an unchanged edit.",
});

export const ConfigKeyDescription = Schema.Struct({
  key: Schema.String.annotate({ description: "Full dotted config path; empty for the document root." }),
  summary: Schema.String.annotate({
    description: "Human-readable type and constraint summary for the value.",
  }),
  description: Schema.optionalKey(Schema.String).annotate({
    description: "Purpose and usage of the config key.",
  }),
  default: Schema.optionalKey(Schema.Json).annotate({
    description: "Schema-declared default when the key is omitted.",
  }),
  keys: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        key: Schema.String.annotate({ description: "Full dotted path of a fixed child key." }),
        summary: Schema.String.annotate({
          description: "Accepted type and constraints for this child value.",
        }),
        description: Schema.optionalKey(Schema.String).annotate({
          description: "Purpose and usage of this child key.",
        }),
      }),
    ),
  ).annotate({ description: "Fixed child keys available in this mapping." }),
  schema: Schema.Json.annotate({
    description: "Self-contained projected JSON Schema with dialect and reachable definitions.",
  }),
}).annotate({
  identifier: "ConfigKeyDescription",
  description: "Schema-derived documentation for a config key or document root.",
});
export type ConfigKeyDescription = typeof ConfigKeyDescription.Type;

const withDescription = (node: SchemaNode, description: string | undefined): SchemaNode => {
  if (typeof node === "boolean" || description === undefined) return node;
  return node.allOf === undefined ? { ...node, description } : node;
};

type ConfigKeyLookupFailure = {
  /** The deepest path that resolved; `validKeys` are its children. */
  readonly parent: ValidationIssuePath;
  readonly validKeys: readonly string[];
  readonly suggestion?: string;
};

type DescribeProjection<A> = (
  description: ConfigKeyDescription,
  kinds: ReturnType<typeof schemaSummary>["kinds"],
  ambiguousBooleans: ReturnType<typeof schemaSummary>["ambiguousBooleans"],
) => A;

/** The projection sees kinds and ambiguous boolean spellings at the selected key, not its children. */
export function describeJsonSchemaPath<A>(
  document: JsonSchema.JsonSchema,
  path: ValidationIssuePath,
  project: DescribeProjection<A>,
): Result.Result<A, ConfigKeyLookupFailure>;
export function describeJsonSchemaPath(
  document: JsonSchema.JsonSchema,
  path: ValidationIssuePath,
): Result.Result<ConfigKeyDescription, ConfigKeyLookupFailure>;
export function describeJsonSchemaPath<A>(
  document: JsonSchema.JsonSchema,
  path: ValidationIssuePath,
  project?: DescribeProjection<A>,
): Result.Result<A | ConfigKeyDescription, ConfigKeyLookupFailure> {
  let node = conjoin(conjuncts(document, document));
  for (const [index, segment] of path.entries()) {
    const child = schemaChild(document, node, segment);
    if (child === undefined) {
      const validKeys = fixedKeys(document, node);
      const suggestion = suggestionForUnknownKey(String(segment), validKeys);
      return Result.fail({
        parent: path.slice(0, index),
        validKeys,
        ...(suggestion === undefined ? {} : { suggestion }),
      });
    }
    node = child;
  }
  const parts = conjuncts(document, node);
  const defaultValue = parts.find((part) => typeof part !== "boolean" && "default" in part);
  const description = primaryDescription(document, node);
  const key = formatValidationIssuePath(path);
  const keys = fixedKeys(document, node).map((name) => {
    const child = schemaChild(document, node, name) ?? true;
    const childDescription = primaryDescription(document, child);
    return {
      key: formatValidationIssuePath([...path, name]),
      summary: schemaSummary(document, child).text,
      ...(childDescription === undefined ? {} : { description: childDescription }),
    };
  });
  const summary = schemaSummary(document, node, project !== undefined);
  const described: ConfigKeyDescription = {
    key,
    summary: summary.text,
    ...(description === undefined ? {} : { description }),
    ...(typeof defaultValue === "object"
      ? { default: Schema.decodeUnknownSync(Schema.Json)(defaultValue.default) }
      : {}),
    ...(keys.length === 0 ? {} : { keys }),
    schema: projectKeySchema(document, withDescription(conjoin(parts), description)),
  };
  return Result.succeed(
    project === undefined ? described : project(described, summary.kinds, summary.ambiguousBooleans),
  );
}
