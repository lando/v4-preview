import { Schema } from "effect";

const Remediation = Schema.NonEmptyString.check(Schema.isPattern(/\S/u));

/** The app has no XHGui service, or more than one. */
export class ProfilerServiceError extends Schema.TaggedError<ProfilerServiceError>()("ProfilerServiceError", {
  message: Schema.String,
  services: Schema.Array(Schema.String),
  remediation: Remediation,
}) {}

export class ProfilerNotRunningError extends Schema.TaggedError<ProfilerNotRunningError>()(
  "ProfilerNotRunningError",
  {
    message: Schema.String,
    service: Schema.String,
    state: Schema.String,
    remediation: Remediation,
  },
) {}

/** XHGui keeps its profiles in something other than a SQLite file. */
export class ProfileStorageUnsupportedError extends Schema.TaggedError<ProfileStorageUnsupportedError>()(
  "ProfileStorageUnsupportedError",
  {
    message: Schema.String,
    service: Schema.String,
    storage: Schema.String,
    remediation: Remediation,
  },
) {}

/** No stored run has the requested id, or, without `id`, nothing is stored yet. */
export class ProfileNotFoundError extends Schema.TaggedError<ProfileNotFoundError>()("ProfileNotFoundError", {
  message: Schema.String,
  service: Schema.String,
  id: Schema.optionalKey(Schema.String),
  remediation: Remediation,
}) {}

export class ProfileFunctionNotFoundError extends Schema.TaggedError<ProfileFunctionNotFoundError>()(
  "ProfileFunctionNotFoundError",
  {
    message: Schema.String,
    id: Schema.String,
    function: Schema.String,
    /** Functions of the run whose name contains the requested text. */
    similar: Schema.Array(Schema.String),
    remediation: Remediation,
  },
) {}

export class ProfileReadError extends Schema.TaggedError<ProfileReadError>()("ProfileReadError", {
  message: Schema.String,
  service: Schema.String,
  exitCode: Schema.Number,
  remediation: Remediation,
}) {}
