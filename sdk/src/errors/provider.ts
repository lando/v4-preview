import { Effect, Schema } from "effect";

import { ListenerObservation } from "../schema/listener-observation.ts";
import { AbsolutePath, PortNumber, ProviderId } from "../schema/primitives.ts";
import { ServiceDataVersionFinding } from "../schema/service-data-version.ts";
import { newerStateRemediation, sanitizeStateWriter } from "./state-version-remediation.ts";

const Remediation = Schema.NonEmptyString.check(Schema.isPattern(/\S/u));
// Schema.Json's Codec view erases constructor input to unknown; recover its JSON input view.
const Json = Schema.toEncoded(Schema.Json);

const ProviderErrorBase = {
  providerId: Schema.String,
  operation: Schema.String,
  message: Schema.String,
  details: Schema.optional(Json),
  remediation: Remediation,
  cause: Schema.optional(Schema.Unknown),
};

export class RouteProviderMismatchError extends Schema.TaggedError<RouteProviderMismatchError>()(
  "RouteProviderMismatchError",
  {
    message: Schema.String.annotate({ description: "Why the app cannot use the host router." }),
    providerId: ProviderId.annotate({ description: "Provider selected for the app." }),
    hostProviderId: ProviderId.annotate({ description: "Host provider running the global app and router." }),
    remediation: Remediation.annotate({ description: "Options to align providers or disable routing." }),
  },
) {}

export class ProviderUnavailableError extends Schema.TaggedError<ProviderUnavailableError>()(
  "ProviderUnavailableError",
  ProviderErrorBase,
) {}

export class AppliedStateVersionError extends Schema.TaggedError<AppliedStateVersionError>()(
  "AppliedStateVersionError",
  {
    providerId: Schema.String,
    operation: Schema.String,
    path: Schema.String,
    storedVersion: Schema.Int,
    supportedVersion: Schema.Int,
    writtenBy: Schema.optionalKey(
      Schema.String.annotate({ description: "Lando version that wrote the applied state, when recorded." }),
    ),
    scope: Schema.Literals(["app", "provider"]),
    appId: Schema.optionalKey(Schema.String),
    message: Schema.String,
    remediation: Remediation,
    cause: Schema.optional(Schema.Unknown),
  },
) {}

export const appliedStateVersionError = ({
  reader,
  remediation,
  writtenBy,
  ...input
}: Pick<
  typeof AppliedStateVersionError.Type,
  | "providerId"
  | "operation"
  | "path"
  | "storedVersion"
  | "supportedVersion"
  | "scope"
  | "appId"
  | "cause"
  | "writtenBy"
> & { readonly reader?: string; readonly remediation?: string }): AppliedStateVersionError => {
  const writer = sanitizeStateWriter(writtenBy);
  return new AppliedStateVersionError({
    ...input,
    ...(writer === undefined ? {} : { writtenBy: writer }),
    message: `A newer Lando wrote applied state file "${input.path}" with applied-state version ${input.storedVersion}; this Lando supports version ${input.supportedVersion}. Lando cannot safely change the affected runtime resources.${input.scope === "provider" ? " This file protects every app on this provider." : ""}`,
    remediation: remediation ?? newerStateRemediation({ ...input, writtenBy: writer, reader }),
  });
};

export class ProviderCapabilityError extends Schema.TaggedError<ProviderCapabilityError>()(
  "ProviderCapabilityError",
  {
    ...ProviderErrorBase,
    capability: Schema.String,
    requiredValue: Json,
    actualValue: Schema.optional(Json),
  },
) {}

export class ProviderConfigError extends Schema.TaggedError<ProviderConfigError>()(
  "ProviderConfigError",
  ProviderErrorBase,
) {}

export class ProviderInternalError extends Schema.TaggedError<ProviderInternalError>()(
  "ProviderInternalError",
  ProviderErrorBase,
) {}

export class ArtifactBuildError extends Schema.TaggedError<ArtifactBuildError>()("ArtifactBuildError", {
  ...ProviderErrorBase,
  service: Schema.optional(Schema.String),
  transcriptPath: Schema.optional(AbsolutePath),
  outputTail: Schema.optional(Schema.String),
}) {}

const ServiceStartLogTail = Schema.Struct({
  service: Schema.String,
  lines: Schema.Array(Schema.String).annotate({
    description:
      "Redacted service log lines in the order the service wrote them, at most 50 entries and 4,000 characters. Error-severity lines are kept before the newest lines. A line longer than 1,000 characters keeps its head and ends with ` …[truncated]`; each run of left-out lines appears as one `[lando omitted N lines]` entry (`1 line` for one).",
  }),
  truncated: Schema.Boolean,
  exitCode: Schema.optional(Schema.Number),
  timedOut: Schema.optional(Schema.Boolean),
});
export type ServiceStartLogTail = typeof ServiceStartLogTail.Type;

const DataVersionRestorePoint = Schema.Struct({
  id: Schema.String.annotate({ description: "Snapshot id of the restore point." }),
  createdAt: Schema.String.annotate({
    description: "When the restore point was saved, as an ISO 8601 UTC time.",
  }),
  label: Schema.String.annotate({ description: "Database name shown to people, such as MySQL." }),
  series: Schema.String.annotate({ description: "Version of the data in the restore point." }),
  command: Schema.String.annotate({
    description:
      "Command that goes back to the restore point and continues. Lando saves the current data as an undo point first.",
  }),
});

export class ServiceDataVersionError extends Schema.TaggedError<ServiceDataVersionError>()(
  "ServiceDataVersionError",
  {
    app: Schema.String,
    service: Schema.String,
    providerId: Schema.optionalKey(Schema.String),
    dataVersion: ServiceDataVersionFinding,
    image: Schema.String,
    appliedImage: Schema.optionalKey(Schema.String),
    restorePoint: Schema.optionalKey(DataVersionRestorePoint).annotate({
      description:
        "Verified restore point the selected version can open. Absent when Lando has none for this volume, or could not list its snapshots, which `cause` then says.",
    }),
    cause: Schema.optionalKey(Schema.Unknown),
    message: Schema.String,
    remediation: Remediation,
  },
) {}

export class ServiceRestorePointError extends Schema.TaggedError<ServiceRestorePointError>()(
  "ServiceRestorePointError",
  {
    app: Schema.String,
    service: Schema.String,
    dataVersion: Schema.Struct({ label: Schema.String, from: Schema.String, to: Schema.String }),
    cause: Schema.optionalKey(Schema.Unknown),
    message: Schema.String,
    remediation: Remediation,
  },
) {}

/** Moving a database's data to a new version failed. The old data is still there unless `dataState` is `moved`. */
export class ServiceDataMigrationError extends Schema.TaggedError<ServiceDataMigrationError>()(
  "ServiceDataMigrationError",
  {
    app: Schema.String,
    service: Schema.String,
    dataVersion: Schema.Struct({ label: Schema.String, from: Schema.String, to: Schema.String }),
    dataState: Schema.Literals(["unchanged", "unknown", "moved"]).annotate({
      description:
        "What the database volume holds: the old data, the new data, or, after an interrupted replacement, one of the two in full. The next start settles that.",
    }),
    reason: Schema.String.annotate({
      description:
        "Stable code for what went wrong: one the service type's migration command reported, or Lando's own.",
    }),
    restorePoint: Schema.optionalKey(Schema.String).annotate({
      description: "Snapshot id of the restore point that was kept.",
    }),
    message: Schema.String,
    remediation: Remediation,
    cause: Schema.optionalKey(Schema.Unknown),
  },
) {}

/**
 * A refused `storage:reset` request for named services. Every reason is a refusal
 * before the reset stops, removes, or deletes anything.
 */
export class ServiceStorageResetError extends Schema.TaggedError<ServiceStorageResetError>()(
  "ServiceStorageResetError",
  {
    app: Schema.String,
    reason: Schema.Literals([
      "invalid-request",
      "selection-required",
      "nothing-to-reset",
      "target-not-mounted",
      "target-not-resettable",
      "selection-changed",
      "unproven-volume",
      "unexpected-holder",
    ]).annotate({ description: "Why the storage reset was refused." }),
    service: Schema.optionalKey(Schema.String).annotate({
      description: "Service the refusal names, when one mount decided it.",
    }),
    store: Schema.optionalKey(Schema.String).annotate({ description: "Native volume name, when known." }),
    target: Schema.optionalKey(Schema.String).annotate({
      description: "Container destination the request named, when one did.",
    }),
    stores: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: "Authoritative native volume names the current selection would reset.",
    }),
    holders: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: "Services that mount a reset store or hold one live.",
    }),
    message: Schema.String,
    remediation: Remediation,
  },
) {}

/**
 * A refused parked start. Every reason is a refusal before the start changes anything.
 */
export class ServiceParkError extends Schema.TaggedError<ServiceParkError>()("ServiceParkError", {
  app: Schema.String,
  reason: Schema.Literals([
    "selection-required",
    "companion",
    "completion-intent",
    "database",
    "parked-dependency",
    "parked-build-step",
  ]).annotate({
    description:
      "Why the parked start was refused: no services were named, a named service is a generated companion of another service, runs to completion, holds a database or versioned data, or a service started normally depends on a parked service or its build step.",
  }),
  service: Schema.optionalKey(Schema.String).annotate({
    description: "Service the refusal names, when one decided it.",
  }),
  dependency: Schema.optionalKey(Schema.String).annotate({
    description: "Parked service that a normally started service depends on, for dependency refusals.",
  }),
  message: Schema.String,
  remediation: Remediation,
}) {}

/** A service that did not become or stay ready, including a command that stopped while the app was being applied. */
export class ServiceNotReadyError extends Schema.TaggedError<ServiceNotReadyError>()("ServiceNotReadyError", {
  message: Schema.String.annotate({ description: "What happened to the service, in plain words." }),
  app: Schema.String.annotate({ description: "Name of the app whose service is not ready." }),
  service: Schema.String.annotate({ description: "Planned service that is not ready." }),
  providerId: Schema.String.annotate({ description: "Provider responsible for the service." }),
  reason: Schema.Literals([
    "not-running",
    "inspect-failed",
    "healthcheck-failed",
    "healthcheck-timeout",
  ]).annotate({
    description:
      "Why the service is not ready. `not-running` means its command stopped (`state` is `exited`, `dead` or omitted), its container was restarted, replaced or seen in another state such as `paused`, or a run-to-completion job was still running when Lando stopped waiting. Otherwise Lando could not inspect it, or its healthcheck failed or ran out of time.",
  }),
  remediation: Remediation.annotate({ description: "App-kind-specific diagnosis and recovery commands." }),
  exitCode: Schema.optional(
    Schema.Number.annotate({ description: "Observed terminal process exit code, when available." }),
  ),
  state: Schema.optional(Schema.String.annotate({ description: "Redacted last observed container state." })),
  attempts: Schema.optional(
    Schema.Number.annotate({ description: "Number of healthcheck attempts performed." }),
  ),
  lastStatus: Schema.optional(
    Schema.String.annotate({ description: "Redacted last probe or provider observation detail." }),
  ),
  listener: Schema.optional(ListenerObservation),
  dataVersion: Schema.optionalKey(ServiceDataVersionFinding),
  logTail: Schema.optional(
    ServiceStartLogTail.annotate({ description: "Bounded, redacted service log snapshot." }),
  ),
}) {}

export const PublishRefusal = Schema.Struct({
  reason: Schema.Literals(["permission-denied", "occupied"]).annotate({
    description: "Why the container engine refused the host-port publication.",
  }),
  hostPorts: Schema.NonEmptyArray(PortNumber).annotate({
    description: "Pinned host ports identified in the engine's refusal.",
  }),
  unprivilegedPortStart: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Engine-reported lowest unprivileged port, when available.",
  }),
});
export type PublishRefusal = typeof PublishRefusal.Type;

export class ServiceStartError extends Schema.TaggedError<ServiceStartError>()("ServiceStartError", {
  ...ProviderErrorBase,
  service: Schema.String,
  logTail: Schema.optional(ServiceStartLogTail),
  listener: Schema.optional(ListenerObservation),
  dataVersion: Schema.optionalKey(ServiceDataVersionFinding),
  publishRefusal: Schema.optionalKey(PublishRefusal).annotate({
    description: "Classified engine refusal to publish one or more of the service's pinned host ports.",
  }),
}) {}

export class ServiceExecError extends Schema.TaggedError<ServiceExecError>()("ServiceExecError", {
  ...ProviderErrorBase,
  service: Schema.String,
}) {}

export class ServiceNotFoundError extends Schema.TaggedError<ServiceNotFoundError>()("ServiceNotFoundError", {
  ...ProviderErrorBase,
  service: Schema.String,
}) {}

export class NoProviderInstalledError extends Schema.TaggedError<NoProviderInstalledError>()(
  "NoProviderInstalledError",
  {
    message: Schema.String,
    remediation: Remediation.pipe(
      Schema.withConstructorDefault(Effect.succeed("Run `lando setup` to install a runtime provider.")),
    ),
  },
) {}

export class CapabilityError extends Schema.TaggedError<CapabilityError>()("CapabilityError", {
  message: Schema.String,
  service: Schema.optional(Schema.String),
  feature: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
  capability: Schema.String,
  providerId: Schema.String,
  remediation: Remediation,
}) {}

export class PublicationUnsupportedError extends Schema.TaggedError<PublicationUnsupportedError>()(
  "PublicationUnsupportedError",
  {
    message: Schema.String,
    service: Schema.String,
    providerId: Schema.String,
    capability: Schema.Literal("hostPortPublish"),
    remediation: Remediation,
  },
) {}

const ProviderSetupErrorBase = {
  providerId: ProviderId,
  message: Schema.String,
  remediation: Remediation,
};

export class ProviderSetupUnsupportedHostError extends Schema.TaggedError<ProviderSetupUnsupportedHostError>()(
  "ProviderSetupUnsupportedHostError",
  {
    ...ProviderSetupErrorBase,
    prerequisite: Schema.String,
    host: Schema.optional(Schema.Struct({ id: Schema.String, versionId: Schema.String })),
  },
) {}

export class VolumeOperationError extends Schema.TaggedError<VolumeOperationError>()("VolumeOperationError", {
  ...ProviderErrorBase,
  store: Schema.optional(Schema.String),
  /** The engine refused deletion because the volume is in use; names may be unavailable. */
  inUseBy: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

export class ServiceCopyError extends Schema.TaggedError<ServiceCopyError>()("ServiceCopyError", {
  ...ProviderErrorBase,
  service: Schema.optional(Schema.String),
}) {}

/**
 * `details.reason` of a `ServiceCopyError` from a copy-out bound to an expected
 * container that was removed or replaced. Its inspection may have answered 404,
 * which a caller must not read as "the path does not exist".
 */
export const SERVICE_COPY_CONTAINER_IDENTITY_CHANGED = "container-identity-changed";

export class ArtifactTransferError extends Schema.TaggedError<ArtifactTransferError>()(
  "ArtifactTransferError",
  {
    ...ProviderErrorBase,
    artifactRef: Schema.optional(Schema.String),
  },
) {}
