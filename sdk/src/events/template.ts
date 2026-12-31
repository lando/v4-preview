import { Schema } from "effect";
import { Timestamp } from "./_shared.ts";

const source = {
  scope: Schema.Literal("template").annotate({ description: "Template lifecycle event scope." }),
  sourceKind: Schema.Literals(["git", "index", "local", "bundled"]).annotate({
    description: "Where the template was acquired.",
  }),
  timestamp: Timestamp.annotate({ description: "UTC instant when the event was emitted." }),
};
const outcome = Schema.Literals(["success", "failure", "interrupted"]).annotate({
  description: "Terminal observation at the operation boundary.",
});
export const TemplateEvent = Schema.Union([
  Schema.TaggedStruct("pre-template-acquire", source),
  Schema.TaggedStruct("post-template-acquire", { ...source, outcome }),
  Schema.TaggedStruct("pre-template-run", source),
  Schema.TaggedStruct("post-template-run", { ...source, outcome }),
]).annotate({ description: "Template lifecycle events without source addresses, files or answers." });
export type TemplateEvent = typeof TemplateEvent.Type;
