import { Schema } from "effect";
import { ToolingVarLiteral } from "./primitives.ts";

const INCLUDE_WHEN_DESCRIPTION =
  "Boolean or whole-value {{ ... }} expression over recipe and env, checked at Landofile load time. False skips the include before acquisition, and for kind: tooling also turns off the entry with the same namespace and source from a lower Landofile layer; includes update and verify ignore this condition.";

const IncludeWhen = Schema.Union([
  Schema.Boolean.annotate({ description: INCLUDE_WHEN_DESCRIPTION }),
  Schema.String.annotate({ description: INCLUDE_WHEN_DESCRIPTION }),
]).annotate({ description: INCLUDE_WHEN_DESCRIPTION });

export const IncludeEntry = Schema.Union([
  Schema.String,
  Schema.Struct({
    source: Schema.String.annotateKey({
      description: "Local fragment path or remote source specifier to resolve during Landofile loading.",
    }),
    when: Schema.optionalKey(IncludeWhen).annotateKey({ description: INCLUDE_WHEN_DESCRIPTION }),
    kind: Schema.optionalKey(Schema.Literals(["landofile", "compose", "tooling"])).annotate({
      description:
        'The fragment content semantics: "landofile" is a Landofile fragment; "compose" is a Compose fragment routed through the same parser, rejection, and decode path; "tooling" is a tooling fragment carrying only tooling: and nested kind: tooling includes:. This is not source transport.',
    }),
    path: Schema.optionalKey(Schema.String).annotateKey({
      description: "Path to the fragment within the acquired remote source.",
    }),
    version: Schema.optionalKey(Schema.String).annotateKey({
      description: "Version selector for the remote source, resolved when updating include pins.",
    }),
    namespace: Schema.optionalKey(Schema.String).annotate({
      description:
        'kind: "tooling" only: the sub-namespace included tasks register under. Required unless flatten is true.',
    }),
    flatten: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'kind: "tooling" only: when true, included task names register unprefixed instead of under the include namespace.',
    }),
    internal: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'kind: "tooling" only: when true, every task contributed by this include is hidden.',
    }),
    optional: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'kind: "tooling" only: when true, a missing fragment file is skipped instead of failing.',
    }),
    aliases: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: 'kind: "tooling" only: additional namespaces the included tasks also register under.',
    }),
    excludes: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description:
        'kind: "tooling" only: fragment task names dropped before flattening or namespace registration.',
    }),
    vars: Schema.optionalKey(Schema.Record(Schema.String, ToolingVarLiteral)).annotate({
      description:
        'kind: "tooling" only: literal vars applied to every included task unless the task defines its own value.',
    }),
  }),
]).annotate({
  description: "Local or remote fragment included during Landofile composition.",
});
export type IncludeEntry = typeof IncludeEntry.Type;
