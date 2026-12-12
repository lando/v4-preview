import { deriveAuthoringAst, getJsonSchemaWithDeprecations, layerMerge } from "@lando/sdk/schema";
import { Schema } from "effect";
import { type JsonSchema, isJsonObject } from "../../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../../scripts/schema-compatibility/normalize.ts";
import { wireObject } from "../x-extension-wire-proof.ts";

// Independently freeze the optional git sources list of a build.artifact step; never import the live
// ServiceConfig. Normalization strips field descriptions, so the modeled field is the constraint only.
const imageDirectory = /^\/(?:[A-Za-z0-9_-][A-Za-z0-9._+-]*)(?:\/[A-Za-z0-9_-][A-Za-z0-9._+-]*)*$/u;
// Authoring artifacts publish no leaf string pattern (the step's `user` loses its pattern too), so
// only the bare projection carries the image directory pattern.
const modelFor = (mode: "bare" | "authoring" | "fragment") => {
  const source = Schema.Struct({
    git: Schema.String.check(Schema.isMinLength(1)),
    ref: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
    path:
      mode === "bare"
        ? Schema.String.check(Schema.isMaxLength(256), Schema.isPattern(imageDirectory))
        : Schema.String.check(Schema.isMaxLength(256)),
  });
  const sources = Schema.optionalKey(layerMerge(Schema.NonEmptyArray(source), { kind: "replace" }));
  // The step's `run` is the witness that picks the projection mode of a historical step object.
  return Schema.Struct({ run: Schema.String.check(Schema.isMinLength(1)), sources });
};

// Frozen copy of the composite authoring text grammar a string site accepts.
const COMPOSITE_EXPRESSION_PATTERN =
  "^(?:\\{\\{\\{\\{|\\$\\$\\{|\\{\\{#(?:(?!#\\}\\})[\\s\\S])*#\\}\\}|(?!\\{\\{|\\$\\$\\{|\\$\\{|\\$[A-Za-z_])[\\s\\S])*(?:\\{\\{(?!#)(?:(?!\\{\\{|\\}\\})[\\s\\S])+\\}\\}|\\$(?:[A-Za-z_][A-Za-z0-9_]*|\\{(?:secret:[^}]+|[A-Za-z_][A-Za-z0-9_]*(?:(?::-|-|:\\?|:\\+)[^}]*)?)\\}))";
const wholeExpressionPattern = /^\{\{(?!#)-?(?:(?!\{\{|\}\})[\s\S])+?-?\}\}(?![\s\S])/u;
const slotFor = (kind: "string" | "number" | "boolean" | "array" | "object" | "unknown") => {
  if (kind === "string")
    return Schema.String.check(
      Schema.makeFilter(() => true, {
        "~structural": true,
        toJsonSchema: () => ({ pattern: COMPOSITE_EXPRESSION_PATTERN }),
      }),
    ).ast;
  return kind === "unknown"
    ? Schema.String.annotate({}).ast
    : Schema.String.check(Schema.isPattern(wholeExpressionPattern)).ast;
};

const stepObject = (value: unknown): JsonSchema | undefined => {
  if (Array.isArray(value)) return value.map(stepObject).find((found) => found !== undefined);
  if (!isJsonObject(value)) return undefined;
  if (isJsonObject(value.properties) && value.properties.run !== undefined) return value;
  return stepObject(Object.values(value));
};

export const buildSourcesDeltas = (["bare", "authoring", "fragment"] as const).map((mode) => {
  const model = modelFor(mode);
  const projected =
    mode === "bare"
      ? model
      : Schema.make<Schema.Codec<unknown>>(
          deriveAuthoringAst(model.ast, {
            partial: mode === "fragment",
            directives: mode === "fragment",
            slotFor,
            rootExpression: false,
          }),
        );
  const schema = normalizeJsonSchema(
    wireObject(getJsonSchemaWithDeprecations(projected, { onExcessProperty: "error" })),
  );
  const fields = wireObject(stepObject(schema)?.properties);
  return { mode, field: wireObject(fields.sources), witness: wireObject(fields.run) };
});
