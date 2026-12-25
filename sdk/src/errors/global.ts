import { Effect, Schema } from "effect";
import { isLandoScratchSlug } from "../schema/physical-names.ts";

export class GlobalServiceCapabilityError extends Schema.TaggedError<GlobalServiceCapabilityError>()(
  "GlobalServiceCapabilityError",
  {
    message: Schema.String,
    id: Schema.String,
    plugin: Schema.optional(Schema.String),
    missing: Schema.Array(Schema.String),
    providerId: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class GlobalServiceCollisionError extends Schema.TaggedError<GlobalServiceCollisionError>()(
  "GlobalServiceCollisionError",
  {
    message: Schema.String,
    id: Schema.String,
    plugins: Schema.Array(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/**
 * A user app's name resolves to an app id Lando keeps for itself: the global
 * app's, or one shaped like a scratch app's. Raised during user-app resolution
 * before any plan is built.
 */
export class AppIdReservedError extends Schema.TaggedError<AppIdReservedError>()("AppIdReservedError", {
  reserved: Schema.String,
  /** A usable name close to the reserved one. */
  suggested: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).pipe(
    Schema.withConstructorDefault(Effect.succeed("Set a different app name in your Landofile.")),
  ),
}) {
  constructor(props: Schema.Struct.MakeIn<typeof AppIdReservedError.fields>, options?: Schema.MakeOptions) {
    super(
      {
        ...props,
        remediation:
          props.remediation ?? `Rename the project in your Landofile, e.g. name: ${props.suggested}.`,
      },
      options,
    );
  }

  override readonly message = isLandoScratchSlug(this.reserved)
    ? `The app name "${this.reserved}" is reserved. Names like scratch-<name>-<6 hex digits> are used by scratch apps.`
    : `The app id "${this.reserved}" is reserved for the global Lando app and cannot be used as a project name.`;
}

/**
 * Another app already uses this app's id on the same container engine. Raised by
 * a start, restart, rebuild, storage reset, or tooling auto-start before it
 * changes anything. Volumes are named after the folder's recorded data name, so
 * for a volume `appId` is that data name's id.
 */
export class AppIdCollisionError extends Schema.TaggedError<AppIdCollisionError>()("AppIdCollisionError", {
  message: Schema.String,
  appId: Schema.String,
  appRoot: Schema.String,
  ownerRoot: Schema.String,
  /** Set only when the other app was started from another Lando data root. */
  ownerDataRoot: Schema.optionalKey(Schema.String),
  /** What the other app holds the id with: its containers, or a volume that keeps its data. */
  resource: Schema.Literals(["container", "volume"]),
  /** A name nothing on the engine uses. Set only when giving it to this app fixes the collision. */
  suggested: Schema.optionalKey(Schema.String),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

/**
 * Umbrella error for global-app state transitions and path management
 * performed by `GlobalAppService`.
 */
export class GlobalAppError extends Schema.TaggedError<GlobalAppError>()("GlobalAppError", {
  message: Schema.String,
  operation: Schema.optional(Schema.String),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  cause: Schema.optional(Schema.Unknown),
}) {}

/**
 * A user app's start required a global service that is not present in the
 * resolved global app plan (its contributing plugin is not installed, the
 * service is disabled, or its provider capability requirements were not met).
 * Raised by the auto-start integration during a user app's `start`.
 */
export class GlobalServiceMissingError extends Schema.TaggedError<GlobalServiceMissingError>()(
  "GlobalServiceMissingError",
  {
    message: Schema.String,
    requested: Schema.Array(Schema.String),
    available: Schema.Array(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/**
 * The global Lando app failed to auto-start while bringing up a user app that
 * declared a dependency on one or more global services. Chains the underlying
 * global-app failure in `cause` so the user-app start error points at the real
 * root cause.
 */
export class GlobalAutoStartError extends Schema.TaggedError<GlobalAutoStartError>()("GlobalAutoStartError", {
  message: Schema.String,
  app: Schema.String,
  services: Schema.Array(Schema.String),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).pipe(
    Schema.withConstructorDefault(
      Effect.succeed(
        "Run lando meta global start to diagnose and repair the required global services before starting this app.",
      ),
    ),
  ),
  cause: Schema.optional(Schema.Unknown),
}) {}

export class GlobalDistConflictError extends Schema.TaggedError<GlobalDistConflictError>()(
  "GlobalDistConflictError",
  {
    message: Schema.String,
    path: Schema.String,
    reason: Schema.Literals(["foreign-file", "manual-edit"]),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class GlobalLandofilePathConflictError extends Schema.TaggedError<GlobalLandofilePathConflictError>()(
  "GlobalLandofilePathConflictError",
  {
    message: Schema.String,
    path: Schema.String,
    expected: Schema.Literals(["file", "directory"]),
    actual: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}
