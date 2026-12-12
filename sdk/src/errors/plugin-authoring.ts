import { Schema } from "effect";

/**
 * A plugin authoring project cannot get the dependency tree its Lando build provides:
 * the vendored SDK identity differs, an installed package disagrees, or the payload
 * could not be installed. The remediation names the version that owns the project.
 */
export class PluginAuthoringError extends Schema.TaggedError<PluginAuthoringError>()("PluginAuthoringError", {
  message: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  pluginRoot: Schema.String,
  packageName: Schema.optional(Schema.String),
  expected: Schema.optional(Schema.String),
  actual: Schema.optional(Schema.String),
}) {}
