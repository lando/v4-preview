import { Schema } from "effect";
import { DeprecationNotice } from "./deprecation.ts";
import { Environment } from "./environment-value.ts";
import { CommandSpec, PortablePath, ToolingVarLiteral } from "./primitives.ts";
import { ToolingArgShape, ToolingFlagShape } from "./tooling-input.ts";
import { inputNamedKeys } from "./user-named-keys.ts";

// ==== Effective task data, after shorthand and environment normalization.

/**
 * What a tooling step does when its target service is not running: `start` starts it normally;
 * `park` starts it parked, running Lando's holding process in place of the service's own.
 */
export const ToolingWhenStopped = Schema.Literals(["start", "park"]).annotate({
  description:
    "What Lando does when a tooling step's service is not running: `start` (default) starts it with its prerequisites; `park` starts it parked, its container running Lando's holding process instead of the service's own. A running service is used as it is.",
});
export type ToolingWhenStopped = typeof ToolingWhenStopped.Type;

const target = {
  service: Schema.optionalKey(Schema.String),
  dir: Schema.optionalKey(PortablePath),
  user: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(Environment),
  whenStopped: Schema.optionalKey(ToolingWhenStopped),
};
const step = Schema.Struct({ ...target, cmd: Schema.String });
const variable = Schema.Union([
  ToolingVarLiteral,
  Schema.Struct({
    sh: Schema.String,
    service: target.service,
    env: target.env,
    sensitive: Schema.optionalKey(Schema.Literal(true)),
  }),
]);

export const CompiledToolingTask = Schema.Struct({
  ...target,
  disabled: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  cmd: Schema.optionalKey(CommandSpec),
  cmds: Schema.optionalKey(Schema.Array(Schema.Union([Schema.String, step]))),
  flags: Schema.optionalKey(Schema.Record(Schema.String, ToolingFlagShape).annotate(inputNamedKeys)),
  args: Schema.optionalKey(Schema.Record(Schema.String, ToolingArgShape).annotate(inputNamedKeys)),
  arguments: Schema.optionalKey(Schema.Literal(false)),
  wrapper: Schema.optionalKey(Schema.Boolean),
  destructive: Schema.optionalKey(Schema.Boolean),
  vars: Schema.optionalKey(Schema.Record(Schema.String, variable)),
  deprecated: Schema.optionalKey(DeprecationNotice),
});
export type CompiledToolingTask = typeof CompiledToolingTask.Type;
