import { Schema } from "effect";

const Position = Schema.Struct({
  line: Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: "One-based line." }),
  column: Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: "One-based column." }),
});

export const DuplicateMappingKey = Schema.Struct({
  coordinateSpace: Schema.Literals(["authored", "rendered"]).annotate({
    description: "Whether positions refer to the source file or the rendered YAML.",
  }),
  first: Position.annotate({ description: "Start of the first key in the mapping." }),
  repeated: Position.annotate({ description: "Start of the repeated key in the same mapping." }),
});
