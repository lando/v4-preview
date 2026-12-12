/**
 * `ServiceFeature` contract — the published surface a feature author programs
 * against, and the mutable draft surface core hands to each feature's `apply`.
 *
 * A service is composed from a `base` (`l337` or `lando`) plus a sequence of
 * priority-ordered features. Each feature mutates a provider-neutral
 * in-memory draft through {@link ServiceFeatureContext}; core's composition
 * engine seeds the draft, runs features in ascending `priority`, and emits a
 * provider-neutral plan draft. Features emit INTENT ONLY: the context exposes
 * no provider id, no provider capabilities, and no realization decision, so a
 * feature cannot choose a bind/accelerated strategy or read provider state.
 * Provider realization is the single finalization stage's job, not a feature's.
 */
import { type Effect, Schema } from "effect";

import type { ServiceFeatureError } from "../errors/index.ts";
import { BuildGitSource } from "../schema/artifacts.ts";
import type {
  ArtifactBuildSpec,
  ArtifactRef,
  BindMountPlan,
  CertificatePlan,
  CommandSpec,
  DatabaseConnection,
  DependencyPlan,
  EndpointDeclaration,
  EnvironmentValue,
  HealthcheckPlan,
  HostAliasPlan,
  InlineMountPlan,
  ListenerAuthority,
  MountPlan,
  PortablePath,
  ProviderCapabilities,
  ServiceConfig,
  ServiceDataVersion,
  ServiceFeatureValidationResult,
  TmpfsMountPlan,
  VolumeMountPlan,
} from "../schema/index.ts";
import type { ServiceTypeHostFacts } from "./plugins.ts";

/**
 * A mount a feature declares, stripped of the `realization` decision. Features
 * declare WHAT to mount; whether the mount is a provider-native bind or routed
 * through a file-sync engine is decided later by core's finalization stage.
 */
export type ServiceMountIntent =
  | Omit<BindMountPlan, "realization" | "role" | "mountKey" | "syncOwner" | "origin">
  | Omit<TmpfsMountPlan, "origin">
  | Omit<InlineMountPlan, "origin">;

/**
 * The app-source mount a feature declares, stripped of the `realization`
 * decision (same reasoning as {@link ServiceMountIntent}).
 */
export type ServiceAppMountIntent = Pick<BindMountPlan, "source" | "target" | "readOnly"> &
  Required<Pick<BindMountPlan, "excludes" | "includes">>;

/** A host CA file injected into a derived service image after digest verification. */
export const ServiceCaFileDescriptor = Schema.Struct({
  path: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  digest: Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
  archiveName: Schema.String.pipe(
    Schema.check(Schema.isMaxLength(80)),
    Schema.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u)),
  ),
});
export type ServiceCaFileDescriptor = typeof ServiceCaFileDescriptor.Type;

/**
 * The warning an app-phase step reports instead of failing. Lando adds the step's exit status or
 * provider failure to `message`.
 */
export const ServiceBuildStepAdvisory = Schema.Struct({
  code: Schema.Literal("LANDO_SERVICE_CA_TRUST_NOT_INSTALLED"),
  message: Schema.String,
  remediation: Schema.String,
});
export type ServiceBuildStepAdvisory = typeof ServiceBuildStepAdvisory.Type;

/**
 * A build step a feature declares. `ServicePlan` carries no build-step slot;
 * the draft retains build-step intent for the build-orchestration
 * consumer. Provider-neutral: a feature never names a provider here.
 */
/**
 * Who owns a mounted data tree. Filesystem-free: it names principals, never
 * paths on the host.
 *
 * - `planned-user`: the planned service user owns the tree. `seededOwners`
 *   names the principals the type's own image already gives the target to,
 *   which a fresh volume inherits and which therefore need no preparation.
 * - `each-writer`: every process that writes the store keeps its own directory
 *   inside it, as in a cache several apps and users share. No single user is
 *   given the tree; its root stays root-owned with mode `1777` so any writer
 *   can create a directory there and none can remove another's. Set `seededRoot`
 *   when the feature's image already provides that ownership and mode.
 */
export type DataStoreOwnershipIntent =
  | { readonly owner: "planned-user"; readonly seededOwners: ReadonlyArray<string> }
  | { readonly owner: "each-writer"; readonly seededRoot?: true };

/** Image directories created without executing image binaries or changing its user. */
export const ServiceBuildDirectoryCommand = Schema.Struct({
  directories: Schema.NonEmptyArray(
    Schema.String.pipe(
      Schema.check(
        Schema.isPattern(/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*)(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/u),
      ),
    ),
  ),
});
export type ServiceBuildDirectoryCommand = typeof ServiceBuildDirectoryCommand.Type;

const BuildAcquisitionFile = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/u),
);

const BuildAcquisitionContextName = Schema.String.check(
  Schema.isMaxLength(60),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/u),
);
const BuildAcquisitionImagePath = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._+-]*)(?:\/[A-Za-z0-9_-][A-Za-z0-9._+-]*)*$/u),
);

const NpmBuildAcquisition = Schema.Struct({
  kind: Schema.Literal("npm"),
  name: Schema.String.check(Schema.isPattern(/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u)),
  version: Schema.String,
  contextName: BuildAcquisitionContextName,
  destination: BuildAcquisitionImagePath,
  integrity: Schema.optionalKey(
    Schema.Union(
      (
        [
          ["sha224", 56],
          ["sha256", 64],
          ["sha384", 96],
          ["sha512", 128],
        ] as const
      ).map(([algorithm, length]) =>
        Schema.Struct({
          algorithm: Schema.Literal(algorithm),
          hex: Schema.String.check(Schema.isPattern(new RegExp(`^[a-f0-9]{${length}}$`, "u"))),
          file: Schema.optionalKey(BuildAcquisitionFile),
        }),
      ),
    ),
  ),
});

/** One pinned file fetched on the host, verified by its SHA-256, and copied to `path` in the image. */
const FileBuildAcquisition = Schema.Struct({
  kind: Schema.Literal("file"),
  url: Schema.String.check(Schema.isPattern(/^https:\/\/[^\s]+$/u)),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  contextName: BuildAcquisitionContextName,
  path: BuildAcquisitionImagePath,
  executable: Schema.Boolean,
});

/**
 * One git repository fetched on the host, its `.git` directory removed, and copied to `destination` in
 * the image. A full commit `ref` pins the tree; a tag, branch, or absent ref is resolved on each build.
 */
const GitBuildAcquisition = Schema.Struct({
  kind: Schema.Literal("git"),
  // The authored locator rules, so no plan-carried locator can hold a credential.
  url: BuildGitSource.fields.git,
  ref: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  contextName: BuildAcquisitionContextName,
  destination: BuildAcquisitionImagePath,
});

export const ServiceBuildAcquisition = Schema.Union([
  NpmBuildAcquisition,
  FileBuildAcquisition,
  GitBuildAcquisition,
]);
export type ServiceBuildAcquisition = typeof ServiceBuildAcquisition.Type;

export interface ServiceBuildStepIntent {
  /** Optional stable id for ordering/dedup by the build orchestrator. */
  readonly id?: string;
  /** Build phase the step belongs to (e.g. `"prebuild"`, `"build"`, `"postbuild"`). */
  readonly phase: string;
  /** The command(s) to run for this step. */
  readonly command: CommandSpec | ServiceBuildDirectoryCommand;
  /**
   * Container identity this step runs as. Planning fills an omitted value with
   * the service's planned user when that user exists. Artifact realization still
   * treats a still-omitted value as the final service or inherited image identity.
   */
  readonly user?: string;
  /** Resolved immutable artifact identities included in the image build key but not rendered as commands. */
  readonly buildKeyInputs?: Readonly<Record<string, unknown>>;
  /** Verified host CA files copied into the derived build context for this step. */
  readonly caFiles?: ReadonlyArray<ServiceCaFileDescriptor>;
  readonly acquisitions?: ReadonlyArray<ServiceBuildAcquisition>;
  /** Step ids this step depends on, if any. */
  readonly dependsOn?: ReadonlyArray<string>;
  /**
   * App phase only: Lando runs the step quietly before the build phase, outside its progress
   * output and dependency gates. A failure never fails the start; Lando reports only this
   * warning and runs the step again on the next start.
   */
  readonly advisory?: ServiceBuildStepAdvisory;
}

/**
 * The mutable draft surface handed to a feature's `apply`. Backed by a
 * provider-neutral draft, NOT a finished `ServicePlan`. Exposes read-only
 * service/base facts plus intent mutators. It deliberately exposes no
 * `providerId`, no `provider`, no `capabilities`, and no draft accessor, so a
 * feature can only emit intent — it cannot read provider state or make a
 * realization/bind decision.
 */
export interface ServiceFeatureContext {
  /** Declare a prepared dependency tree. The planner appends the environment owner's user[:group] to prepare argv. */
  addDependencyEnvironment(
    intent: import("../schema/dependency-environment.ts").DependencyEnvironmentIntent,
  ): void;
  /** The service's name in the resolved Landofile. */
  readonly serviceName: string;
  /** The resolved service type id (e.g. `"php"`, `"compose"`). */
  readonly serviceType: string;
  /** The base this service composes onto. */
  readonly base: "l337" | "lando";
  /** Whether this is the app's primary service. */
  readonly primary: boolean;
  /** The app name, when known. */
  readonly appName?: string | undefined;
  /** Derive persisted defaults (databases, passwords, buckets) from this name so they survive a rename. Defaults to appName. */
  readonly dataName?: string | undefined;
  /** Absolute host path of the app root. */
  readonly appRoot: string;
  /** Host identity facts (os/user/uid/gid/home), when the planner supplied them. */
  readonly host?: ServiceTypeHostFacts | undefined;
  /** The service type's normalized config for this service. */
  readonly normalizedConfig: ServiceConfig;
  readonly authoredMounts: ReadonlyArray<MountPlan>;
  readonly connection?: DatabaseConnection | undefined;
  /** This feature's decoded config (from its `FeatureRef.config`, via `schema`). */
  readonly config: Readonly<Record<string, unknown>>;

  /** The name of a data store that belongs to this service alone. */
  serviceStoreName(role: string): string;
  /** Add or overwrite an environment variable on the draft. */
  addEnv(name: string, value: EnvironmentValue): void;
  /**
   * Default an environment variable from this service's own primary published
   * hostname. Planning fills the value once it resolves the service's routes,
   * and only when the author set no value (an authored empty string opts out).
   * Omitted when routing is disabled or the service publishes no concrete route.
   */
  defaultEnvFromPrimaryRouteHostname(name: string): void;
  /** Add a mount (without a realization decision). */
  addMount(mount: ServiceMountIntent): void;
  /** Set the app-source mount (without a realization decision). */
  setAppMount(mount: ServiceAppMountIntent): void;
  /** Add a build step (retained on the draft for the build orchestrator). */
  addBuildStep(step: ServiceBuildStepIntent): void;
  /** Add or overwrite a provider-neutral service plan extension. */
  addExtension(key: string, value: unknown): void;
  /**
   * Add a data-store mount, optionally declaring who owns the mounted tree.
   *
   * A feature states the requirement; planning prepares the tree in the image.
   * For `planned-user`, planning decides whether the planned user can be given
   * that ownership and refuses before any provider action when it cannot.
   */
  addStorage(storage: Omit<VolumeMountPlan, "type" | "origin">, ownership?: DataStoreOwnershipIntent): void;
  /** Add a service dependency. */
  addDependency(dependency: DependencyPlan): void;
  /** Add a host alias. */
  addHostAlias(alias: HostAliasPlan): void;
  /** Set the service healthcheck. */
  setHealthcheck(healthcheck: HealthcheckPlan): void;
  /** Set startup readiness independently from ongoing health. */
  setReadiness(readiness: HealthcheckPlan): void;
  /** Set structured listener ownership and configuration advice, not an observed failure cause. */
  setListenerAuthority(authority: ListenerAuthority): void;
  setDataVersion(contract: ServiceDataVersion): void;
  /** Set the service certificate plan. */
  setCerts(certs: CertificatePlan): void;
  /** Set the service entrypoint. */
  setEntrypoint(entrypoint: CommandSpec): void;
  /** Set the command and declare which launcher defaults it supports. */
  setCommand(command: CommandSpec, options?: LauncherCommandOptions): void;
  /** Set native container init intent. Authored init takes precedence. */
  setInit(init: boolean): void;
  /** Set the artifact (image ref or build spec). */
  setArtifact(artifact: ArtifactRef | ArtifactBuildSpec): void;
  /** Set the in-container user. */
  setUser(user: string): void;
  /** Set the working directory. */
  setWorkingDirectory(path: PortablePath): void;
}

export interface LauncherCommandOptions {
  /** Pure validation of the authored suffix. Return the first reserved argument, if any. */
  readonly extraArgs?: (
    args: readonly string[],
  ) => { readonly index: number; readonly remediation: string } | undefined;
  /** This command uses the catalog project account with the image's own entrypoint. */
  readonly projectUser?: true;
}

/**
 * A composable service feature. `apply` mutates the draft via
 * {@link ServiceFeatureContext} and emits provider-neutral intent only. `schema`
 * (when present) decodes the feature's config before `apply`. `requires`
 * declares provider-capability metadata for later capability planning; a
 * feature MUST NOT read capabilities itself.
 */
export interface ServiceFeatureDefinition {
  readonly id: string;
  readonly schema?: Schema.Codec<unknown>;
  readonly priority: number;
  readonly requires?: ReadonlyArray<keyof ProviderCapabilities>;
  /** Validate final inherited facts with Original decoded config, no mutators or runtime IO. */
  readonly validateEffective?: (
    ctx: ServiceEndpointContext,
  ) => Effect.Effect<ServiceFeatureValidationResult, ServiceFeatureError>;
  /** Declare listeners without applying features or acquiring runtime resources. */
  readonly declareEndpoints?: (
    ctx: ServiceEndpointContext,
  ) => Effect.Effect<readonly (typeof EndpointDeclaration.Encoded)[], ServiceFeatureError>;
  readonly apply: (ctx: ServiceFeatureContext) => Effect.Effect<void, ServiceFeatureError>;
}

/** Immutable declaration facts, with the original decoded feature configuration. */
export type ServiceEndpointContext = Pick<
  ServiceFeatureContext,
  | "serviceName"
  | "serviceType"
  | "base"
  | "primary"
  | "appName"
  | "dataName"
  | "appRoot"
  | "host"
  | "normalizedConfig"
  | "connection"
  | "config"
>;
