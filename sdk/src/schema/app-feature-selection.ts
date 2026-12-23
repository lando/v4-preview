import { Schema } from "effect";

/**
 * Gates declarations and application against resolved service identities and
 * their complete declared feature sets. Application cannot change these facts.
 * A feature that does not match is a no-op.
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

/**
 * Chooses resolved services by immutable resolved facts. Used for both `selectors` (the services a
 * feature may read) and `mutates` (the subset of those it may write).
 */
export const AppFeatureSelectors = Schema.Struct({
  types: Schema.optionalKey(Schema.Array(Schema.String)),
  framework: Schema.optionalKey(Schema.Array(Schema.String)),
  hasFeature: Schema.optionalKey(Schema.Array(Schema.String)),
  names: Schema.optionalKey(Schema.Array(Schema.String)),
  fromConfig: Schema.optionalKey(Schema.String),
});
export type AppFeatureSelectors = typeof AppFeatureSelectors.Type;
