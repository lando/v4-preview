import { Schema } from "effect";

/**
 * Gates declarations and application against resolved service identities and
 * their complete declared feature sets. A feature that does not match is a no-op.
 */
export const AppFeatureActivation = Schema.Struct({
  services: Schema.optionalKey(
    Schema.Struct({
      type: Schema.optionalKey(Schema.String),
      hasFeature: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type AppFeatureActivation = typeof AppFeatureActivation.Type;

/** Chooses which resolved services an activated app feature mutates using immutable resolved facts. */
export const AppFeatureSelectors = Schema.Struct({
  types: Schema.optionalKey(Schema.Array(Schema.String)),
  framework: Schema.optionalKey(Schema.Array(Schema.String)),
  hasFeature: Schema.optionalKey(Schema.Array(Schema.String)),
  names: Schema.optionalKey(Schema.Array(Schema.String)),
  fromConfig: Schema.optionalKey(Schema.String),
});
export type AppFeatureSelectors = typeof AppFeatureSelectors.Type;
