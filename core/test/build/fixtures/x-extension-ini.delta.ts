import { deriveAuthoringAst, getJsonSchemaWithDeprecations } from "@lando/sdk/schema";
import { Schema } from "effect";
import { normalizeJsonSchema } from "../../../../scripts/schema-compatibility/normalize.ts";
import { wireObject } from "../x-extension-wire-proof.ts";

// Independently freeze the optional php.ini settings map; never import the live ServiceConfig.
// Normalization strips field descriptions, so the independently modeled field is the constraint only.
const scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
const value = Schema.Union([scalar, Schema.Array(scalar).check(Schema.isMinLength(1))]);
const directiveName = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/u;
const ini = Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isPattern(directiveName)), value));
const extraArgs = Schema.optionalKey(Schema.Array(Schema.String));
const model = Schema.Struct({ ini, extraArgs });

export const iniDeltas = (["bare", "authoring", "fragment"] as const).map((mode) => {
  const projected =
    mode === "bare"
      ? model
      : Schema.make<Schema.Codec<unknown>>(
          deriveAuthoringAst(model.ast, {
            partial: mode === "fragment",
            directives: mode === "fragment",
            slotFor: (kind) =>
              kind === "string" || kind === "unknown"
                ? Schema.String.annotate({}).ast
                : Schema.String.check(
                    Schema.isPattern(/^\{\{(?!#)-?(?:(?!\{\{|\}\})[\s\S])+?-?\}\}(?![\s\S])/u),
                  ).ast,
            rootExpression: false,
          }),
        );
  const schema = normalizeJsonSchema(
    wireObject(getJsonSchemaWithDeprecations(projected, { onExcessProperty: "error" })),
  );
  const fields = wireObject(schema.properties);
  return { mode, field: wireObject(fields.ini), witness: wireObject(fields.extraArgs) };
});
