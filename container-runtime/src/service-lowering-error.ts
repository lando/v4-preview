import { Schema } from "effect";

/**
 * A plan value the container create request cannot represent. `field` names the
 * authored field or knob when one is known, so the fix can be located.
 */
export class ServiceLoweringError extends Schema.TaggedError<ServiceLoweringError>()("ServiceLoweringError", {
  service: Schema.String,
  fragment: Schema.Literals(["healthcheck", "mounts", "compose", "supervision", "parking"]),
  field: Schema.String,
  message: Schema.String,
  remediation: Schema.String,
  details: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
}) {}
