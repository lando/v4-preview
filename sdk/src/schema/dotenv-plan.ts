import { Schema } from "effect";

// Keep the plan schema separate so canonical plan modules never load an authoring codec.
export const ServiceDotenvPlan = Schema.Struct({
  file: Schema.String.annotateKey({
    description: "App-root-relative dotenv file this service reads, canonicalized by the planner.",
  }),
  seed: Schema.optionalKey(Schema.String).annotateKey({
    description: "App-root-relative file whose bytes start a missing dotenv file, when declared.",
  }),
  values: Schema.Record(Schema.String, Schema.String).annotateKey({
    description: "Every value of the dotenv file, merged across the services that declare it.",
  }),
}).annotate({
  identifier: "ServiceDotenvPlan",
  title: "Service Dotenv Plan",
  description:
    "Resolved dotenv intent for one service: the file, its optional seed, and the file's merged literal values.",
});
export type ServiceDotenvPlan = typeof ServiceDotenvPlan.Type;
