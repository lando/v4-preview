import { Schema } from "effect";

const Remediation = Schema.NonEmptyString.check(Schema.isPattern(/\S/u));

export class ConfigUpgradeNotFoundError extends Schema.TaggedError<ConfigUpgradeNotFoundError>()(
  "ConfigUpgradeNotFoundError",
  { message: Schema.String, id: Schema.String, remediation: Remediation },
) {}

/** Writing `file` would leave `path` unsettled. `source` names the file that decides its value. */
export class ConfigUpgradeBlockedError extends Schema.TaggedError<ConfigUpgradeBlockedError>()(
  "ConfigUpgradeBlockedError",
  {
    message: Schema.String,
    id: Schema.String,
    path: Schema.String,
    file: Schema.String,
    source: Schema.optionalKey(Schema.String),
    remediation: Remediation,
  },
) {}
