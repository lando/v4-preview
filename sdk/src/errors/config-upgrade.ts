import { Schema } from "effect";

export class ConfigUpgradeNotFoundError extends Schema.TaggedError<ConfigUpgradeNotFoundError>()(
  "ConfigUpgradeNotFoundError",
  {
    message: Schema.String,
    id: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class ConfigUpgradeConflictError extends Schema.TaggedError<ConfigUpgradeConflictError>()(
  "ConfigUpgradeConflictError",
  {
    message: Schema.String,
    id: Schema.String,
    path: Schema.String,
    services: Schema.Array(Schema.String),
    rivals: Schema.Array(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class ConfigUpgradeShadowError extends Schema.TaggedError<ConfigUpgradeShadowError>()(
  "ConfigUpgradeShadowError",
  {
    message: Schema.String,
    id: Schema.String,
    path: Schema.String,
    file: Schema.String,
    shadowFile: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class ConfigUpgradeWriteDeniedError extends Schema.TaggedError<ConfigUpgradeWriteDeniedError>()(
  "ConfigUpgradeWriteDeniedError",
  {
    message: Schema.String,
    id: Schema.optional(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}
