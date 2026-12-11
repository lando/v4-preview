import { Schema } from "effect";

// ============================================================================
// Generated job that runs a service's `build.prepare` steps before it starts.
// ============================================================================

export const BUILD_PREPARE_JOB_EXTENSION_KEY = "@lando/core/build-prepare-job";

/** Marks the job; `digest` identifies its steps and the identity they run as. */
export const BuildPrepareJob = Schema.Struct({
  consumer: Schema.String,
  digest: Schema.String,
});

export const BUILD_PREPARE_EXTENSION_KEY = "@lando/core/build-prepare";

/** Stamped on the prepared service, so a changed job also replaces the service it prepares. */
export const BuildPrepareStamp = Schema.Struct({
  job: Schema.String,
  digest: Schema.String,
});
