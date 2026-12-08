import { Schema } from "effect";
import { AppRef } from "../schema/networking.ts";

/** An implicit start must not resume an unfinished attempt for a different scope. */
export class PendingStartScopeError extends Schema.TaggedError<PendingStartScopeError>()(
  "PendingStartScopeError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class AppDataIdentityError extends Schema.TaggedError<AppDataIdentityError>()("AppDataIdentityError", {
  appRoot: Schema.String.annotate({
    description: "Canonical app folder whose durable data identity could not be established.",
  }),
  message: Schema.String.annotate({ description: "Reason the data identity cannot be used safely." }),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).annotate({
    description: "Action that restores readable data identity or allows a fresh plan on retry.",
  }),
  cause: Schema.optional(Schema.Unknown).annotate({
    description: "State store failure behind an unreadable or unwritable data identity record.",
  }),
}) {}

/** Creation never relocates an app that has applied state on another provider. */
export class AppPlacementError extends Schema.TaggedError<AppPlacementError>()("AppPlacementError", {
  app: AppRef.annotate({ description: "App whose canonical root already has an applied realization." }),
  desiredProviderId: Schema.String.annotate({ description: "Provider selected for creation." }),
  realizedProviderId: Schema.String.annotate({ description: "Provider holding the applied plan." }),
  runningApps: Schema.optional(
    Schema.Array(AppRef).annotate({
      description: "Running dependent apps that block an explicit setup provider switch.",
    }),
  ),
  message: Schema.String.annotate({ description: "Human-readable placement mismatch." }),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).annotate({
    description: "Commands to retire or retain the existing realization.",
  }),
}) {}

/** A command that reads a running app found no running service to read. */
export class AppNotRunningError extends Schema.TaggedError<AppNotRunningError>()("AppNotRunningError", {
  message: Schema.String.annotate({ description: "Why the app counts as not running." }),
  app: Schema.String.annotate({ description: "Name of the app." }),
  reason: Schema.Literals(["not-started", "stopped"]).annotate({
    description:
      "not-started: Lando has no applied state for the app. stopped: no applied service is running; each is stopped, paused, absent, or a completed one-shot job.",
  }),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).annotate({
    description: "How to start the app.",
  }),
}) {}

/** `--only` named a check the running app does not have. */
export class CheckNotFoundError extends Schema.TaggedError<CheckNotFoundError>()("CheckNotFoundError", {
  message: Schema.String.annotate({ description: "Which requested ids matched no check." }),
  ids: Schema.Array(Schema.String).annotate({ description: "Requested check ids that matched no check." }),
  available: Schema.Array(Schema.String).annotate({
    description: "Every check id the running app has, in plan order.",
  }),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).annotate({
    description: "How to pick a valid check id.",
  }),
}) {}

/**
 * Resolution failure raised by the App-handle resolver (`resolveApp` /
 * `runtime.app`). A single tagged error whose `reason` discriminates the
 * documented selector-validation outcomes:
 *
 * - `ambiguous`    — more than one usable selector field with no way to
 *                    validate the higher-precedence field against the lower.
 * - `mismatch`     — a higher-precedence field disagrees with a compatible
 *                    lower-precedence field (e.g. an explicit `id` that does
 *                    not match the Landofile at `root`).
 * - `missing-root` — a decoded `LandofileShape` selector was supplied without
 *                    the mandatory explicit `root`.
 * - `unknown-id`   — an `id` selector could not be resolved at the current
 *                    bootstrap level.
 * - `not-found`    — no Landofile could be discovered for the selector.
 */
/**
 * A mutating app operation waited for the per-app advisory lock and the
 * finite wait budget expired. Another live Lando command still holds the lock.
 */
export class AppLockTimeoutError extends Schema.TaggedError<AppLockTimeoutError>()("AppLockTimeoutError", {
  message: Schema.String,
  app: Schema.String,
  timeoutMs: Schema.Number,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  cause: Schema.optional(Schema.Unknown),
}) {}

export class AppResolveError extends Schema.TaggedError<AppResolveError>()("AppResolveError", {
  message: Schema.String,
  reason: Schema.Literals([
    "ambiguous",
    "mismatch",
    "missing-root",
    "unknown-id",
    "not-found",
    "provider-unavailable",
    "plan-failed",
  ]),
  /** The selector field(s) involved in the failure, for diagnostics. */
  detail: Schema.optional(Schema.String),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  cause: Schema.optional(Schema.Unknown),
}) {}
