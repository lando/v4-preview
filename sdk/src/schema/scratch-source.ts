import { Schema } from "effect";

const summaryDigest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}(?![\s\S])/u));

/** Scratch provenance for listing and persistence, never the acquisition payload. */
export const ScratchSourceSummary = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("fork").annotate({ description: "Forked source app." }) }),
  Schema.Struct({
    kind: Schema.Literal("recipe").annotate({ description: "Recipe source." }),
    ref: Schema.String.annotate({ description: "Recipe reference." }),
  }),
  Schema.Struct({
    kind: Schema.Literal("config"),
    sourceRootIdentity: summaryDigest,
    configDigest: summaryDigest,
  }),
]);
