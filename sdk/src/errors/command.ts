import { Schema } from "effect";

export class LandoInUseError extends Schema.TaggedError<LandoInUseError>()("LandoInUseError", {
  message: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  reason: Schema.Literals(["command-running", "uninstall-running", "unavailable"]),
}) {}

/** A command's requested process data stream cannot be used or could not be read. */
export class CommandStdioError extends Schema.TaggedError<CommandStdioError>()("CommandStdioError", {
  message: Schema.String,
  command: Schema.String,
  stream: Schema.Literals(["stdin", "stdout"]),
  reason: Schema.Literals(["terminal", "unavailable", "read"]),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  cause: Schema.optional(Schema.Unknown),
}) {}

/**
 * Confirmation for a destructive command was declined, or could not be
 * presented at all. `reason: "declined"` means the user (or MCP client) was
 * asked and said no, cancelled, or answered invalidly; `reason:
 * "non-interactive"` means no prompt could be presented. The confirmed work
 * did not start. `commandId` and `flag` are enough to build the retry:
 * rerun that command with that flag once the change is wanted.
 */
export class CommandConfirmationError extends Schema.TaggedError<CommandConfirmationError>()(
  "CommandConfirmationError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    reason: Schema.Literals(["declined", "non-interactive"]),
    /** Canonical id of the command that asked. */
    commandId: Schema.String,
    /** Flag that answers the question, without dashes. */
    flag: Schema.String,
    /** What the command would have done, in order, when it can say so. */
    steps: Schema.optionalKey(Schema.Array(Schema.String)),
  },
) {}

/** The first word of a CLI invocation names no built-in, plugin, or app command. */
export class UnknownCommandError extends Schema.TaggedError<UnknownCommandError>()("UnknownCommandError", {
  message: Schema.String,
  commandToken: Schema.String,
  /** Services claiming the same implicit package-manager command. */
  eligibleServices: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Routable spellings closest to what was typed, best first; empty when nothing is close. */
  suggestions: Schema.Array(Schema.String),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

/** A flag before a command's verbatim tail is not one the command declares. */
export class UnknownCliFlagError extends Schema.TaggedError<UnknownCliFlagError>()("UnknownCliFlagError", {
  message: Schema.String,
  flag: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

/** A declared CLI flag got no value, an empty value, or a value its declaration rejects. */
export class MalformedCliFlagValueError extends Schema.TaggedError<MalformedCliFlagValueError>()(
  "MalformedCliFlagValueError",
  {
    message: Schema.String,
    flag: Schema.String,
    issue: Schema.Literals([
      "missing",
      "empty",
      "invalid_integer",
      "invalid_option",
      "unexpected",
      "repeated",
    ]),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/**
 * A plugin- or tooling-contributed top-level alias collides with a reserved
 * built-in top-level alias (for example the bare `run` alias reserved for
 * `apps:scratch:run`, or the `scratch`/`scratch:*` aliases reserved for
 * `apps:scratch:*`). Raised at command registration, plan time for surviving
 * service-type tooling names, or tooling invocation; user
 * `commandAliases.custom:` overrides are the sanctioned remap path.
 */
export class CommandAliasConflictError extends Schema.TaggedError<CommandAliasConflictError>()(
  "CommandAliasConflictError",
  {
    message: Schema.String,
    /** The top-level alias that was claimed. */
    alias: Schema.String,
    /** What tried to claim the alias (a command id, tooling task, or plugin). */
    claimedBy: Schema.String,
    /** Canonical built-in command id the alias is reserved for. */
    reservedFor: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/** A per-app custom alias points at no registered built-in or cached app command. */
export class CommandAliasTargetError extends Schema.TaggedError<CommandAliasTargetError>()(
  "CommandAliasTargetError",
  {
    message: Schema.String,
    alias: Schema.String,
    target: Schema.String,
    closeMatches: Schema.Array(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/**
 * A built-in alias the app's last command index remapped or disabled can't be routed, because the
 * app's Landofile, which may have changed that alias, failed to load. Lando refuses rather than run a
 * built-in the user moved; the canonical id still runs it.
 */
export class CommandAliasUnresolvedError extends Schema.TaggedError<CommandAliasUnresolvedError>()(
  "CommandAliasUnresolvedError",
  {
    message: Schema.String,
    /** The alias token that was typed. */
    alias: Schema.String,
    /** Canonical id of the built-in the alias runs by default. */
    commandId: Schema.String,
    /** The Landofile load failure that left the alias undecided. */
    loadError: Schema.Struct({
      _tag: Schema.String,
      message: Schema.String,
      remediation: Schema.optional(Schema.String),
    }),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/**
 * A `lando:` step's `flags`, `args`, or `raw` failed validation against the
 * target command's `LandoCommandSpec` at compile time (literals) or invocation
 * time (expression-resolved values).
 */
export class CommandInputValidationError extends Schema.TaggedError<CommandInputValidationError>()(
  "CommandInputValidationError",
  {
    message: Schema.String,
    /** Canonical id of the target command. */
    target: Schema.String,
    /** Offending flag or arg key. */
    field: Schema.String,
    kind: Schema.Literals(["flag", "arg"]),
    /** Machine-readable validation reason (e.g. unknown, required, type). */
    reason: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

/**
 * `--json key1,key2` projection failed against a command result.
 */
export class JsonProjectionError extends Schema.TaggedError<JsonProjectionError>()("JsonProjectionError", {
  message: Schema.String,
  /** Canonical command id when the projection is command-scoped. */
  command: Schema.optional(Schema.String),
  keys: Schema.Array(Schema.String),
  available: Schema.Array(Schema.String),
  reason: Schema.Literals(["unknown_key", "duplicate_key", "non_object_result", "format_conflict"]),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

/** `--jq` cannot be combined with bare `--json`. */
export class JsonJqConflictError extends Schema.TaggedError<JsonJqConflictError>()("JsonJqConflictError", {
  message: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

/** A `--jq` expression failed to evaluate, timed out, or exceeded size limits. */
export class JqExpressionError extends Schema.TaggedError<JqExpressionError>()("JqExpressionError", {
  message: Schema.String,
  expression: Schema.String,
  reason: Schema.Literals(["eval", "timeout", "too_large", "missing_value"]),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  detail: Schema.optional(Schema.String),
}) {}
