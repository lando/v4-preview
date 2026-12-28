import { Schema, type SchemaAST } from "effect";

// ============================================================================
// Collection layer policy, attached before optionalKey and on both codec views.
// ============================================================================

/** Namespaced annotation selecting a collection's Landofile layer policy. */
export const SchemaLayerMergeAnnotationId = "lando/schema/LayerMerge" as const;

export const LayerMergeRule = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("assignments").annotate({ description: "Merge map and list assignments by name." }),
    syntax: Schema.Literals(["environment", "labels", "args"]).annotate({
      description: "The service field whose list syntax supplies assignment names.",
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("replace").annotate({ description: "Replace the inherited collection wholesale." }),
  }),
  Schema.Struct({
    kind: Schema.Literal("keyed").annotate({ description: "Merge the collection by its declared identity." }),
    identity: Schema.Literals([
      "route-match",
      "dependency-service",
      "extension-name",
      "log-id",
      "endpoint-name",
      "port-name",
      "filter-name-or-kind",
      "schedule-name",
    ]).annotate({ description: "Named authored-value projection and atomic key implementation." }),
    whenUnkeyed: Schema.Literal("replace").annotate({
      description: "Replace when either collection has an unkeyed entry.",
    }),
    onMatch: Schema.Literals(["merge", "replace-on-kind-change"]).annotate({
      description: "How a matched entry overlays its inherited value.",
    }),
  }),
]).annotate({
  identifier: "LayerMergeRule",
  title: "Layer Merge Rule",
  description: "Declared collection policy for Landofile layers.",
});
export type LayerMergeRule = typeof LayerMergeRule.Type;

export type AssignmentSyntax = Extract<LayerMergeRule, { kind: "assignments" }>["syntax"];

const mergeAnnotations = (rule: LayerMergeRule) => ({
  [SchemaLayerMergeAnnotationId]: rule,
  "x-lando-merge": rule,
});

/** Annotate the service field, since tooling shares its environment codec but replaces lists. */
export const assignmentMerge = (syntax: AssignmentSyntax) =>
  mergeAnnotations({ kind: "assignments", syntax });

/** Attach a serializable policy to a collection schema, preserving its type. */
export const layerMerge = <S extends Schema.Top>(schema: S, rule: LayerMergeRule) =>
  schema.annotate(mergeAnnotations(rule));

/** Read the policy on this AST node without discarding a codec's decoded view. */
export const getLayerMergeRule = (ast: SchemaAST.AST): LayerMergeRule | undefined => {
  const value =
    ast.annotations?.[SchemaLayerMergeAnnotationId] ??
    ast.context?.annotations?.[SchemaLayerMergeAnnotationId];
  return Schema.is(LayerMergeRule)(value) ? value : undefined;
};
