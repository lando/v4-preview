import { Schema } from "effect";
import { LandofileAuthoringFragmentWire } from "./landofile-authoring.ts";
import { LandofileLayer } from "./landofile-reference.ts";
import { SchemaDeclarationInputAnnotationId } from "./map-input.ts";
import { maskedWhenRead } from "./masked-value.ts";

// ==== Authored inspection transport
export const LandofileSourceValue = Schema.Json.annotate({
  identifier: "LandofileSourceValue",
  description:
    "Recursive JSON source data with finite numbers and directive envelopes; literal envelope-shaped maps are escaped.",
});
export type LandofileSourceValue = typeof LandofileSourceValue.Type;

/** A whole authored Landofile. It accepts any source data; redaction reads the authoring schema where the data fits. */
export const LandofileSourceTree = LandofileSourceValue.annotate({
  identifier: "LandofileSourceTree",
  description: "Authored Landofile as recursive JSON source data, whether or not it is valid.",
  [SchemaDeclarationInputAnnotationId]: LandofileAuthoringFragmentWire.ast,
});

export const LandofileSourceDocument = Schema.Struct({
  layer: LandofileLayer.annotate({ description: "Authored layer identity in low-to-high precedence order." }),
  file: Schema.String.annotate({ description: "Absolute source file path." }),
  form: Schema.Literals(["yaml", "typescript"]).annotate({ description: "Source language." }),
  document: LandofileSourceTree,
});
export type LandofileSourceDocument = typeof LandofileSourceDocument.Type;

export const LandofileSourceProjection = Schema.Struct({
  ...LandofileSourceDocument.fields,
  document: Schema.optionalKey(LandofileSourceValue.annotate(maskedWhenRead)),
});
export type LandofileSourceProjection = typeof LandofileSourceProjection.Type;
