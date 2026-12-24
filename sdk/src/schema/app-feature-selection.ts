import { Schema } from "effect";

// Plugin code builds these values, so a clause may be present but undefined; selection reads it as absent.

/**
 * Gates declarations and application against resolved service identities and
 * their complete declared feature sets. Application cannot change these facts.
 * A feature that does not match is a no-op.
 */
export const AppFeatureActivation = Schema.Struct({
  services: Schema.optional(
    Schema.Struct({
      type: Schema.optional(Schema.String),
      hasFeature: Schema.optional(Schema.String),
    }),
  ),
});
export type AppFeatureActivation = typeof AppFeatureActivation.Type;

/**
 * Chooses resolved services by immutable resolved facts. Used for both `selectors` (the services a
 * feature may read) and `mutates` (the subset of those it may write).
 */
export const AppFeatureSelectors = Schema.Struct({
  types: Schema.optional(Schema.Array(Schema.String)),
  framework: Schema.optional(Schema.Array(Schema.String)),
  hasFeature: Schema.optional(Schema.Array(Schema.String)),
  names: Schema.optional(Schema.Array(Schema.String)),
  fromConfig: Schema.optional(Schema.String),
});
export type AppFeatureSelectors = typeof AppFeatureSelectors.Type;
