import { Context, type Effect, type Redacted, Schema, type Scope, type Stream } from "effect";
import type {
  AppResolveError,
  AppliedStateVersionError,
  ArtifactBuildError,
  ArtifactTransferError,
  EnvironmentValueResolutionError,
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  HealthcheckTargetUnsupportedError,
  NoProviderInstalledError,
  PlanReplanRequiredError,
  ProviderCapabilityError,
  ProviderConfigError,
  ProviderInternalError,
  ProviderSetupUnsupportedHostError,
  ProviderUnavailableError,
  SecretStoreError,
  SecretsUnavailableError,
  ServiceCopyError,
  ServiceExecError,
  ServiceNotFoundError,
  ServiceStartError,
  StateStoreError,
  VolumeOperationError,
} from "../errors/index.ts";
import type { NetworkTrustPlan } from "../network-trust/index.ts";
import type { PublicationObservation } from "../schema/endpoint.ts";
import type {
  AbsolutePath,
  AgentSocketBridgeInput,
  AgentSocketBridgeResult,
  AppId,
  AppPlan,
  AppPlanBase,
  AppRef,
  AppliedAppPlan,
  AppliedStateInventory,
  ArtifactListing,
  ArtifactRemoval,
  ArtifactRemovalRequest,
  ArtifactSelector,
  CommandWarning,
  DataRootResource,
  DataRootResourceRemoval,
  DoctorResourceNameQuery,
  EngineIdentity,
  FileSyncSessionSpec,
  HealthcheckPlan,
  HostPlatform,
  HostProxyBridgeInput,
  HostProxyBridgeResult,
  LandoCommandWarning,
  LogSource,
  LogSourceId,
  OutboundProxyConfig,
  OutboundRedirectsConfig,
  PortNumber,
  PortablePath,
  PreparedFileSyncTarget,
  ProviderArtifactRef,
  ProviderCapabilities,
  ProviderId,
  ReclaimableStorageInventory,
  ReclaimableStorageItem,
  ReclaimableStorageRemoval,
  RetainedFileSyncQuiescence,
  ServiceChangeFact,
  ServiceContainerChange,
  ServiceCopyInSpec,
  ServiceCopyOutSpec,
  ServiceName,
  ServicePlan,
  ServiceRunObservation,
  ServiceRunStatus,
  TlsConfig,
  VolumeCreationFact,
  VolumeFilter,
  VolumeIdentity,
  VolumeInfo,
  VolumeLocator,
  VolumeMountPlan,
  VolumeRef,
  VolumeRemovalOutcome,
  VolumeRestoreSpec,
  VolumeSnapshotArtifact,
  VolumeSnapshotInspection,
  VolumeSnapshotRef,
  VolumeSnapshotSpec,
} from "../schema/index.ts";
import type { OwnedResourcesCleanupResult, ResourceOwnership } from "../schema/resource-ownership.ts";
import type { ProviderServiceCreateConfig } from "../schema/service-create-config.ts";
import type { ServiceStopObservation } from "../schema/service-info.ts";
import type { MountObservation } from "../schema/service-mount.ts";
import type {
  BringDownOptions,
  BringDownOutcome,
  ContainerDisposition,
  FileSyncQuiesceResult,
  ObservedBringDown,
} from "../schema/service-shutdown.ts";

export type {
  BringDownOptions,
  BringDownOutcome,
  ContainerDisposition,
  FileSyncQuiesceResult,
  ObservedBringDown,
} from "../schema/service-shutdown.ts";

import type { HostChangeApplier, HostChangeApplyError, HostChangeProposal } from "./host-change.ts";
import type { ProcessResult } from "./process.ts";

export type ProviderError =
  | HealthcheckTargetUnsupportedError
  | PlanReplanRequiredError
  | EnvironmentValueResolutionError
  | SecretStoreError
  | SecretsUnavailableError
  | ArtifactBuildError
  | ProviderCapabilityError
  | ProviderConfigError
  | ProviderInternalError
  | ProviderSetupUnsupportedHostError
  | ProviderUnavailableError
  | AppliedStateVersionError
  | ServiceExecError
  | ServiceNotFoundError
  | ServiceStartError
  | VolumeOperationError
  | ServiceCopyError
  | ArtifactTransferError;

/** A provider and the capabilities that provider reported or declared. */
export interface ProviderPlacement {
  readonly provider: ProviderId;
  readonly capabilities: ProviderCapabilities;
}

export type ProviderSelectionError =
  | NoProviderInstalledError
  | ProviderConfigError
  | ProviderUnavailableError;

export interface ProviderSetupInspectOptions {
  readonly force: boolean;
  readonly runtimeBundleUrl?: string;
  readonly runtimeBundleSha256?: string;
  readonly tls?: TlsConfig;
  readonly outboundProxy?: OutboundProxyConfig;
  readonly outboundRedirects?: OutboundRedirectsConfig;
  /** Parsed values of the setup flags this provider's plugin contributed via `setup.flags`. */
  readonly setupFlags?: Readonly<Record<string, unknown>>;
}

export interface ProviderSetupOptions extends ProviderSetupInspectOptions {
  /** The run's approved host changes; the provider applies the ones it planned, in its own order. */
  readonly hostChanges?: HostChangeApplier;
}

/** Idle proves no workloads are running, but does not describe stored resources. */
export const ProviderStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("running"), message: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ state: Schema.Literal("idle"), message: Schema.optionalKey(Schema.String) }),
]);
export type ProviderStatus = typeof ProviderStatus.Type;

export interface ProviderVersions {
  readonly provider: string;
  readonly runtime?: string;
  readonly bundle?: string;
}

export interface ArtifactBuildContextTree {
  readonly contextName: string;
  readonly destination: string;
  readonly root: string;
  readonly digest: string;
}

/** Verified bytes at host path `source`, copied to image file `path` by a `file` acquisition. */
export interface ArtifactBuildContextFile {
  readonly contextName: string;
  readonly path: string;
  readonly source: string;
  readonly sha256: string;
}

/** One build secret ready for the image build; `uid`, `gid`, and `mode` are the planned ones. */
export interface ResolvedBuildSecret {
  readonly id: string;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly content: Redacted.Redacted<Uint8Array>;
}

/**
 * One service's image build. The engine reuses a built image for every service, in any app, whose
 * image inputs match `buildKey`, so the image MUST depend only on those inputs: the base reference and
 * resolved digest or the build context, spec, args, and target; the service's ordered `build`-phase
 * steps with their users, acquisitions, and CA files; and the final `user`. The service's environment,
 * command, entrypoint, working directory, and mounts apply when the container is created and MUST NOT
 * reach image construction, although `plan` carries them.
 */
export interface ArtifactBuildRequest {
  readonly app: AppId;
  readonly service: ServiceName;
  readonly plan: AppPlanBase;
  readonly buildKey: string;
  /**
   * The name the produced artifact carries. The engine chooses it per data root, provider, service, and
   * build key, so it can later remove exactly what it built.
   */
  readonly ref: string;
  /** Engine-chosen labels the provider sets on every image the build produces. */
  readonly labels: Readonly<Record<string, string>>;
  readonly contextTrees?: ReadonlyArray<ArtifactBuildContextTree>;
  readonly contextFiles?: ReadonlyArray<ArtifactBuildContextFile>;
  /**
   * The proxy every build step downloads through. The provider passes it as the engine's predefined
   * proxy build args, which stay out of the image, and keeps a proxy the service's own `build.args`
   * sets. The URLs can carry credentials, so the provider redacts them from output and errors.
   */
  readonly proxy?: NetworkTrustPlan["proxy"];
  /**
   * The service's `buildSecrets` with their content, present when it has any. The build reads each one
   * by id, and every authored `build.artifact` step also reads it at `/run/secrets/<id>` with this
   * owner and mode. Content MUST NOT reach the image, its history, output, errors, or a host file. A
   * provider without the `buildSecrets` capability fails a request that carries any.
   */
  readonly secrets?: ReadonlyArray<ResolvedBuildSecret>;
  /**
   * Receives the build's output text in arrival order: unredacted and not aligned to lines. The provider
   * awaits each call before reading further, delivers every call before `buildArtifact` returns, and
   * fails with the sink's error when the sink fails.
   */
  readonly onOutput?: (text: string) => Effect.Effect<void, ProviderInternalError>;
}

export type { ProviderArtifactRef } from "../schema/artifacts.ts";

export type ArtifactPullPolicy = "always" | "missing" | "never";

/** Which image, and what to read back from it. */
export interface ArtifactLookupSpec {
  readonly ref: string;
  /** Platform of the image, in os/arch or os/arch/variant form; omitted lets the engine choose its default. */
  readonly platform?: string;
  /** Image environment variables to read back; the provider returns these and never any other. */
  readonly readEnv?: ReadonlyArray<string>;
  /** Read the image's default command for a data migration. */
  readonly readCommand?: boolean;
}

export interface ArtifactPullSpec extends ArtifactLookupSpec {
  /**
   * `always` (the default when omitted) acquires from the artifact's source;
   * `missing` reuses a provider-local copy and acquires only when absent;
   * `never` reuses a provider-local copy and fails without contacting the source when absent.
   */
  readonly policy?: ArtifactPullPolicy;
}

/** What an acquisition or a lookup found. The extra facts stay in memory: never persist, log, or report `env` or `command`. */
export interface PulledArtifact extends ProviderArtifactRef {
  /** The engine's local id for the acquired image. */
  readonly imageId?: string;
  /** The image's CMD, only when requested. */
  readonly command?: ReadonlyArray<string>;
  /** Requested `readEnv` variables the image sets. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface ApplyOptions {
  /**
   * When true, `recordedPlan ?? plan` is the whole applied record, so the provider persists it
   * instead of carrying previous services it does not name. The plan itself may still be partial:
   * the first apply of a whole-app start that needs several sends a record already merged from the
   * previous one. `reconcile` only forces container recreation.
   */
  readonly complete?: boolean;
  readonly reconcile: boolean;
  readonly recordedPlan?: AppPlanBase;
  /**
   * Full dependency graph for a partial apply; not recorded state. It classifies completion intent
   * and supplies the services outside the apply whose `service_healthy` or `service_started` gate a
   * starting consumer observes without starting, stopping, or recreating them.
   */
  readonly completionPlan?: AppPlanBase;
  /**
   * Every service in completionPlan this activation starts, never retained siblings. Pass the same
   * list to each apply of an activation that needs several, and omit it for a single apply. A listed
   * dependency absent from the plan was realized by an earlier apply: its start is satisfied; verify
   * completion and probe health without changing its container. If it has exited or disappeared,
   * fail with `ServiceStartError.details.dependencyExit`, or `details.dependencyUnavailable` with
   * reason `missing`. A listed consumer still to come
   * decides whether a failed start of its dependency is optional.
   */
  readonly activationServices?: readonly ServiceName[];
  readonly signal?: AbortSignal;
  readonly executeReadinessAttempt?: (
    serviceName: ServiceName,
    probe: HealthcheckPlan,
  ) => Effect.Effect<ProcessResult, ProviderError | ExecutionPolicyError | ExecutionSessionClosedError>;
  /**
   * Continue a green `service_healthy` edge before actually starting or replacing its consumer.
   * Never called for kept consumers, non-green gates, or dependencies outside this apply
   * unless the dependency is in activationServices.
   * Await it under the caller's apply context. A returned rejection blocks only a required edge;
   * it does not mean the probe failed and does not describe the resulting state of either container.
   */
  readonly continueHealthyDependency?: (input: {
    readonly consumer: ServiceName;
    readonly dependency: ServiceName;
    readonly containerId: string;
    readonly createdVolumes: readonly VolumeCreationFact[];
  }) => Effect.Effect<
    ServiceStartError | undefined,
    ProviderError | ExecutionPolicyError | ExecutionSessionClosedError
  >;
  readonly resolveServiceEnvironment?: (
    service: ServicePlan,
  ) => Effect.Effect<
    Readonly<Record<string, string>>,
    ProviderError | ExecutionPolicyError | ExecutionSessionClosedError
  >;
  /**
   * Resolves `service.secretFiles`. The provider resolves every service it is about to start before
   * it changes anything, and writes the files only into a container that never started. One that ran
   * before starts again only if it holds the same content; otherwise the provider replaces it. A
   * failure to write one fails the start: a service never runs without a secret it asked for.
   */
  readonly resolveSecretFiles?: (
    service: ServicePlan,
  ) => Effect.Effect<
    ReadonlyArray<ResolvedSecretFile>,
    ProviderError | ExecutionPolicyError | ExecutionSessionClosedError
  >;
  /** Await each verified creation before starting services; failure aborts apply. Never called for adoption. */
  readonly onVolumeCreated?: (
    fact: import("../schema/volume-initialization.ts").VolumeCreationFact,
  ) => Effect.Effect<void, ProviderError>;
}

/**
 * What `apply` would do to one service's container. `otherwise` holds when no open fact changed, and so
 * does the `reason` of a replacement that is certain whatever those facts turn out to be.
 */
export type ServiceChange =
  | { readonly action: "keep" | "start" | "create" }
  | { readonly action: "replace"; readonly reason: NonNullable<ServiceContainerChange["reason"]> }
  | {
      readonly action: "undecided";
      readonly otherwise: "keep" | "start";
      readonly open: readonly [ServiceChangeFact, ...ServiceChangeFact[]];
    };

export interface ServiceChangePreview {
  readonly change: ServiceChange;
  /** A one-shot job this apply may leave alone, because no service that uses it needs it to run. */
  readonly idle?: true;
  /** For an `idle` job that has to be created or replaced to run: the facts that can still make it run. */
  readonly idleUnless?: readonly [ServiceChangeFact, ...ServiceChangeFact[]];
  /**
   * With `replace` for `config`: names of the settings whose create config differs from the service
   * the provider last applied. Never values, and absent without a record or a named difference.
   */
  readonly changedSettings?: ReadonlyArray<string>;
}

export interface PreviewApplyOptions {
  readonly reconcile: boolean;
  /** Judge every running container as stopped, for an operation that stops the app first. */
  readonly afterStop?: boolean;
  /** Facts the caller has not settled in the plan, by service name. */
  readonly open?: Readonly<Record<string, ReadonlyArray<ServiceChangeFact>>>;
  /** Asked only for a container that would start again. `undefined` means the files are not known. */
  readonly resolveSecretFiles?: (
    service: ServicePlan,
  ) => Effect.Effect<
    ReadonlyArray<ResolvedSecretFile> | undefined,
    ExecutionPolicyError | ExecutionSessionClosedError
  >;
}

/** One secret file ready to write; `target`, `uid`, `gid`, and `mode` are the planned ones. */
export interface ResolvedSecretFile {
  readonly target: PortablePath;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly content: Redacted.Redacted<Uint8Array>;
}

/** What one of an app's containers was created with, from the container alone: no plan has to describe it. */
export interface ContainerSecrets {
  readonly containerId: string;
  readonly service: string;
  /** Every variable with a value in the environment the container was created with. */
  readonly environment: Readonly<Record<string, Redacted.Redacted<string>>>;
  /** The variables whose value a secret supplied, as the container's creation label names them. */
  readonly secretVariables: ReadonlyArray<string>;
  /**
   * The other secret-named variables whose value is only what the container's image ships, so it is
   * public. One the provider could not check is left out.
   */
  readonly imageDefaults: ReadonlyArray<string>;
  /** The secret files the container's creation label names and it still holds. */
  readonly files: ReadonlyArray<{
    readonly target: PortablePath;
    readonly content: Redacted.Redacted<Uint8Array>;
  }>;
}

/** The containers a `readContainerSecrets` call must read, by planned service or by native id. */
export interface ContainerSecretsRequest {
  readonly services: ReadonlyArray<string>;
  readonly containerIds?: ReadonlyArray<string>;
  /** Skip what cannot be read of a requested container too, instead of failing the call. */
  readonly bestEffort?: boolean;
}

export interface ApplyResult {
  readonly changed: boolean;
  readonly createdVolumes?: readonly import("../schema/volume-initialization.ts").VolumeCreationFact[];
  /**
   * What apply did to each executed service's container. Providers that cannot report a
   * container-level outcome omit it, and consumers then announce nothing and add no
   * `container` field rather than guessing. Providers that leave generated jobs idle must
   * report outcomes, omitting idle jobs so later consumers can request them again.
   */
  readonly services?: Readonly<Record<string, ServiceContainerChange>>;
}

export interface ServiceSelector {
  readonly app: AppId;
  readonly service: ServiceName;
  readonly plan?: AppPlanBase;
}

/** What one app-network reconcile could not do; an empty list means every app network converged. */
export interface AppNetworkReconcile {
  /** App networks left as they were because the engine refused a step, with its redacted reason. */
  readonly failed: ReadonlyArray<{ readonly network: string; readonly reason: string }>;
}

export interface ServiceExitResult {
  readonly exitCode: number;
}

export interface WaitForExitOptions {
  readonly signal?: AbortSignal;
}

export interface AppSelector {
  readonly app: AppId;
  readonly plan?: AppPlanBase;
}

export interface ExecTarget extends ServiceSelector {
  readonly user?: string;
  readonly expectedContainerId?: string;
}

/**
 * One planned service a temporary container copies. `plan` carries the service's built artifact
 * ref; the caller has already chosen the mounts it may see.
 */
export interface EphemeralServiceTarget extends ServiceSelector {
  readonly plan: AppPlanBase;
  readonly user?: string;
  readonly resolveServiceEnvironment?: ApplyOptions["resolveServiceEnvironment"];
  readonly resolveSecretFiles?: ApplyOptions["resolveSecretFiles"];
  /** Awaited for each verified volume the run creates, before the command starts. */
  readonly onVolumeCreated?: ApplyOptions["onVolumeCreated"];
}

export interface CommandSpec {
  readonly command: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: "inherit" | "ignore";
  readonly stdinStream?: AsyncIterable<Uint8Array>;
  readonly tty?: boolean;
  readonly signal?: AbortSignal;
  readonly terminalSize?: { readonly columns: number; readonly rows: number };
  readonly terminalResize?: Stream.Stream<{ readonly columns: number; readonly rows: number }>;
  /** Internal operation: skip umask wrapping and process supervision. Never set for user payloads. */
  readonly raw?: boolean;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The provider's observation that the container run an exec belonged to ended while the exec was
 * still attached. `state` is the normalized container state the provider observed after that run
 * ended; a running, paused, or unknown container is a new run of the same container.
 */
export interface ExecContainerEnded {
  readonly state: ServiceRunStatus;
}

const execContainerEndedMessage = (service: string, state: ServiceRunStatus): string => {
  switch (state) {
    case "running":
    case "paused":
    case "unknown":
      return `The ${service} container restarted while the command was running, so the command was stopped with it.`;
    case "absent":
    case "created":
    case "restarting":
    case "removing":
    case "exited":
    case "dead":
      return `The ${service} container stopped (${state}) while the command was running, so the command was stopped with it.`;
    default:
      return state satisfies never;
  }
};

/**
 * The coded warning an exec-shaped command reports when the provider observed the container's
 * run end while the command was still attached. `service` is the service whose container ended.
 */
export const execContainerEndedWarning = (
  service: string,
  containerEnded: ExecContainerEnded,
): LandoCommandWarning => ({
  code: "LANDO_EXEC_CONTAINER_ENDED",
  message: execContainerEndedMessage(service, containerEnded.state),
  remediation: `Run \`lando logs -s ${service}\` to see why the container stopped or restarted.`,
  context: { service, state: containerEnded.state },
});

/**
 * An observed exec exit. Only exit status 137 (killed with SIGKILL) can carry the provider's proof
 * that the container run ended; a command killed with SIGKILL inside a running container has no
 * `containerEnded`.
 */
export type ExecExit =
  | { readonly exitCode: number; readonly containerEnded?: never }
  | { readonly exitCode: 137; readonly containerEnded: ExecContainerEnded };

export type ExecChunk = { readonly kind: "stdout" | "stderr"; readonly chunk: Uint8Array } | ExecExit;

export const EphemeralBindMount = Schema.Struct({
  source: Schema.NonEmptyString,
  target: Schema.NonEmptyString,
  readOnly: Schema.optionalKey(Schema.Boolean),
});
export type EphemeralBindMount = typeof EphemeralBindMount.Type;

export const EphemeralMountSource = Schema.Struct({
  containerId: Schema.NonEmptyString,
  readOnly: Schema.Boolean,
});
export type EphemeralMountSource = typeof EphemeralMountSource.Type;

export interface EphemeralRunSpec {
  readonly owner?: AppSelector;
  readonly image: string;
  readonly command: ReadonlyArray<string>;
  readonly mounts?: ReadonlyArray<VolumeMountPlan>;
  readonly binds?: ReadonlyArray<EphemeralBindMount>;
  /** Borrow the realized mounts of an existing service container. */
  readonly mountsFrom?: EphemeralMountSource;
  readonly user?: string;
  /**
   * Runtime user-namespace mode the helper must share with the container
   * whose mounts it borrows (for example `keep-id:uid=33,gid=33`). Without
   * it, `user` ids resolve inside a different namespace and files land on
   * subordinate host ids.
   */
  readonly usernsMode?: string;
  readonly entrypoint?: ReadonlyArray<string>;
  readonly stdin?: "inherit" | "ignore";
  readonly stdinStream?: AsyncIterable<Uint8Array>;
  readonly captureStdout?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly remove?: boolean;
}

/** The empty directory inside a volume where its new contents are built. The caller picks the target. */
export type VolumeStagingMount = Required<Pick<VolumeMountPlan, "type" | "store" | "subpath">> & {
  readonly readOnly: false;
};

/**
 * Writes a volume's new contents into the staging directory. Success means that they are complete,
 * flushed to disk, and mounted by no container any more. The directory's own owner and mode become the
 * volume root's.
 */
export type VolumeFill<E, R> = (staging: VolumeStagingMount) => Effect.Effect<void, E, R>;

/** Where a volume's new contents come from: a tar that the provider unpacks, or the caller itself. */
export type VolumeImportSource<E, R> =
  | {
      /** Uncompressed tar of the volume's contents, excluding Lando's reserved root entries. */
      readonly archive: Stream.Stream<Uint8Array, E, R>;
      readonly fill?: never;
    }
  | { readonly fill: VolumeFill<E, R>; readonly archive?: never };

/**
 * One staged replacement of a volume's contents. The provider owns staging, publication, and
 * cleanup; the caller supplies only the new contents and the last fallible check before anything
 * live changes.
 */
export type VolumeImportSpec<E, R> = VolumeImportSource<E, R> & {
  readonly target: VolumeRef;
  /**
   * Runs exactly once after the new contents are complete in staging and before publication. A
   * failure leaves the live contents unchanged.
   */
  readonly beforeCommit: Effect.Effect<void, E, R>;
  /** Called as soon as the new contents are in place, before the previous ones are removed. */
  readonly onCommit?: () => void;
};

export interface LogTarget extends ServiceSelector {
  /**
   * Read this listed container's console instead of resolving the service through a plan. Only the
   * console is available, and a container that no longer exists has no lines.
   */
  readonly containerId?: string;
}

export interface LogOptions {
  readonly follow: boolean;
  readonly tail?: number;
  readonly since?: string;
  /** Resolved declared file sources; the `console` source is always implicit. */
  readonly sources?: ReadonlyArray<LogSource>;
  /** Optional: restrict the stream to one declared source id. */
  readonly source?: LogSourceId;
}

export interface LogChunk {
  readonly service: ServiceName;
  /** Source id; absent means the implicit `console` (container stdout/stderr) source. */
  readonly source?: LogSourceId;
  readonly stream: "stdout" | "stderr";
  readonly line: string;
  readonly timestamp?: Date;
}

/** Identity and non-run-state evidence from one container inspection or listing. */
export interface ServiceRuntimeFields {
  readonly app: AppId;
  /** Canonical app root proven by provider-owned runtime metadata. */
  readonly appRoot?: AbsolutePath;
  readonly service: ServiceName;
  readonly providerId: ProviderId;
  /** Native container identity: stable across in-place restarts, different after replacement.
   * Omission means consumers cannot prove that container-local work can be reused. */
  readonly containerId?: string;
  readonly nativeName?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly imageIdentity?: string;
  readonly publications: PublicationObservation;
  /** Mount table from the same container inspection, absent when unsupported. */
  readonly mounts?: MountObservation;
  /** Stop signal and grace period from the same container inspection, absent when unreported. */
  readonly stop?: ServiceStopObservation;
  /** Policy restarts the runtime reported for this container, absent when unreported or malformed. */
  readonly restartCount?: number;
  readonly lastStartedAt?: Date;
}

/**
 * One provider observation of a service container. Run state is the closed
 * {@link ServiceRunObservation} (`status`, plus `health` only while running and `exitCode` only
 * once exited), normalized by the provider so consumers never reconcile engine spellings.
 */
export type ServiceRuntimeInfo = ServiceRuntimeFields & ServiceRunObservation;

export interface ServiceRuntimeIdentity {
  readonly containerId: string;
  readonly imageIdentity: string;
}

export interface ListFilter {
  readonly app?: AppId;
  readonly includeScratch?: boolean;
  /** Also report Lando-labeled containers no applied plan accounts for. Used by applied-state
   * evidence and host-wide observation; providers that already discover by label may ignore this flag. */
  readonly includeUnplanned?: boolean;
}

/** Runtime resources owned by one app root that no applied plan accounts for. */
export interface AppliedOrphanGroup {
  readonly providerId: ProviderId;
  readonly appId: AppId;
  readonly services: ReadonlyArray<ServiceRuntimeInfo>;
  readonly volumes: ReadonlyArray<VolumeInfo>;
}

/** What a teardown caller may act on for one app root, before any desired config is loaded. */
export type AppliedTeardownEvidence =
  | {
      readonly kind: "applied";
      readonly plan: AppliedAppPlan;
      readonly ownership?: ReadonlyArray<ResourceOwnership>;
    }
  | {
      readonly kind: "orphans";
      readonly groups: ReadonlyArray<AppliedOrphanGroup>;
      readonly ownership?: ReadonlyArray<ResourceOwnership>;
    }
  | { readonly kind: "owned"; readonly ownership: ReadonlyArray<ResourceOwnership> }
  | { readonly kind: "absent" };

/**
 * How far applied-plan resolution may widen from the lookup root. `"ancestor"` accepts the
 * deepest applied plan whose app root contains the lookup root, which suits a working
 * directory inside an app; `"exact"` requires the plan recorded for that root itself and is
 * what a caller that already resolved its app must use.
 */
export type AppliedPlanLookup = "ancestor" | "exact";

/** Host-level observation state of a provider runtime from `observeRuntime`. */
export type ProviderRuntimeObservation =
  | { readonly state: "running" }
  | { readonly state: "idle" }
  | { readonly state: "unavailable"; readonly error?: ProviderError }
  | { readonly state: "unobserved" };

/** Read-only host-wide evidence; a non-running runtime contributes only applied plans. */
export interface ProviderRuntimeSnapshot {
  readonly providerId: ProviderId;
  readonly runtimeObservation: ProviderRuntimeObservation;
  readonly appliedPlans: ReadonlyArray<AppliedAppPlan>;
  readonly services: ReadonlyArray<ServiceRuntimeInfo>;
  readonly volumes: ReadonlyArray<VolumeInfo>;
}

/** Target identity for pruning an applied-plan record owned by a provider plugin. */
export interface PruneAppliedPlanTarget {
  readonly appId: AppId;
  readonly appRoot: AbsolutePath;
}

/** Structured prune skip when a provider's persisted state was stamped by a newer Lando. */
export interface ProtectedAppliedPlanRecord {
  readonly reason: "newer-version";
  readonly providerId: ProviderId;
  readonly path: string;
  readonly appId?: AppId;
  readonly storedVersion: number;
  readonly supportedVersion: number;
  readonly writtenBy?: string;
  readonly message: string;
  readonly remediation: string;
}

/** Outcome of attempting to prune one applied-plan record from provider storage. */
export type PruneAppliedPlanOutcome =
  | { readonly status: "removed" }
  | { readonly status: "kept" }
  | { readonly status: "protected"; readonly failure: ProtectedAppliedPlanRecord };

export class RuntimeProviderRegistry extends Context.Service<
  RuntimeProviderRegistry,
  {
    readonly list: Effect.Effect<ReadonlyArray<ProviderId>, ProviderUnavailableError>;
    /**
     * Applied plans, across every installed provider contribution, whose `identity.appRoot` exactly
     * equals `root`. Callers pass a canonical root. Filesystem-only: never constructs, initializes,
     * or contacts a runtime. With `providerId`, only that provider's applied state is read. With `appId`,
     * only that app's plans are returned and providers read only that app's records; pass it only when
     * no other app can be realized at `root`.
     */
    readonly appliedPlansFor: (
      root: AbsolutePath,
      options?: { readonly providerId?: ProviderId; readonly observe?: true; readonly appId?: AppId },
    ) => Effect.Effect<
      ReadonlyArray<AppliedAppPlan>,
      ProviderUnavailableError | AppliedStateVersionError | NoProviderInstalledError
    >;
    /** Strict host-wide inventory for one provider, preserving unreadable ownership records.
     * Filesystem-only: never constructs, initializes, or contacts a runtime. */
    readonly appliedStateInventory: (
      providerId: ProviderId,
    ) => Effect.Effect<
      AppliedStateInventory,
      ProviderUnavailableError | AppliedStateVersionError | NoProviderInstalledError
    >;
    readonly hasRecordedOwnership?: (
      providerId: ProviderId,
    ) => Effect.Effect<boolean, ProviderUnavailableError | NoProviderInstalledError>;
    /** Filesystem-only targeted read. Returns undefined only when the app has no record. */
    readonly readAppliedPlanStrict: (
      target: Pick<AppPlanBase, "id" | "provider">,
    ) => Effect.Effect<
      AppliedAppPlan | undefined,
      ProviderUnavailableError | AppliedStateVersionError | NoProviderInstalledError
    >;
    /** Prunes one stale applied-plan record owned by `providerId` when id and root match. */
    readonly pruneAppliedPlan?: (
      providerId: ProviderId,
      target: PruneAppliedPlanTarget,
    ) => Effect.Effect<PruneAppliedPlanOutcome, ProviderError | StateStoreError | NoProviderInstalledError>;
    readonly select: (
      target?: AppPlanBase | ProviderId,
    ) => Effect.Effect<RuntimeProviderShape, ProviderSelectionError>;
    readonly resourceOwnership?: (
      providerId: ProviderId,
      root: AbsolutePath,
    ) => Effect.Effect<ResourceOwnership | undefined, ProviderUnavailableError | NoProviderInstalledError>;
    /** Every ownership inventory one provider recorded, read from the filesystem only. */
    readonly listResourceOwnership?: (
      providerId: ProviderId,
    ) => Effect.Effect<ReadonlyArray<ResourceOwnership>, ProviderUnavailableError | NoProviderInstalledError>;
    /**
     * The applied plan for a lookup root, failing closed on contradictory state. With no matching
     * plan the root is not applied (`undefined`) unless workloads may still run there: containers
     * a running runtime reports, recorded containers on a runtime that could not be checked, or an
     * ownership record that does not name its resources. Retained volumes and recorded networks
     * never block. With the default `"ancestor"` lookup a working directory inside an app
     * resolves that app; `"exact"` never returns an enclosing app's plan.
     */
    readonly resolveAppliedPlan: (
      root: AbsolutePath,
      app?: Pick<AppRef, "kind" | "id">,
      lookup?: AppliedPlanLookup,
    ) => Effect.Effect<
      AppliedAppPlan | undefined,
      AppResolveError | ProviderError | NoProviderInstalledError
    >;
    readonly resolveTeardownEvidence: (
      root: AbsolutePath,
      app?: Pick<AppRef, "kind" | "id">,
    ) => Effect.Effect<AppliedTeardownEvidence, AppResolveError | ProviderError | NoProviderInstalledError>;
    readonly observeRuntime?: Effect.Effect<
      ReadonlyArray<ProviderRuntimeSnapshot>,
      AppResolveError | ProviderError | NoProviderInstalledError
    >;
  }
>()("@lando/core/RuntimeProviderRegistry") {}

export type AppliedFileSyncInspection =
  | { readonly status: "missing" | "ordinary" | "unknown" }
  | {
      readonly status: "accelerated";
      readonly engineId: string;
      readonly sessions: ReadonlyArray<FileSyncSessionSpec>;
    };
export class RuntimeProvider extends Context.Service<
  RuntimeProvider,
  {
    readonly id: string;
    readonly displayName: string;
    readonly version: string;
    readonly platform: HostPlatform;
    /** Engine endpoint this provider talks to. Pull checks are keyed by it, not by provider id alone. */
    readonly runtimeIdentity?: string;
    /** Storage identity from the provider's existing engine observation, not an endpoint cache key. */
    readonly engineIdentity?: EngineIdentity;
    /** Fresh Podman storage marker, without initializing it or starting the runtime. */
    readonly readEngineIdentity?: Effect.Effect<EngineIdentity | undefined>;
    /** Non-blocking engine warnings from the existing observation, without another request. */
    readonly advisories?: ReadonlyArray<CommandWarning>;
    readonly capabilities: ProviderCapabilities;
    /** Apply honors the healthy-dependency continuation contract. Omission means unsupported. */
    readonly healthyDependencyContinuation?: true;

    readonly isAvailable: Effect.Effect<boolean, ProviderUnavailableError>;
    readonly appliedPlans?: Effect.Effect<ReadonlyArray<AppliedAppPlan>, ProviderError>;
    readonly cleanupOwnedResources?: (
      root: AbsolutePath,
      options: OwnedResourcesCleanupOptions,
    ) => Effect.Effect<OwnedResourcesCleanupResult, ProviderError>;
    /**
     * Every container and network on this engine carrying `dev.lando.data-root`, whatever root it
     * names. Read-only. Never starts the engine. Present exactly when capabilities.dataRootResources.
     */
    readonly listDataRootResources?: Effect.Effect<ReadonlyArray<DataRootResource>, ProviderError>;
    /**
     * Removes exactly this object. Re-inspects it by id first: gone gives `absent`, another name or
     * data-root label gives `changed`. Then runs `stillOrphaned`; false gives `changed`. Then stops
     * and removes a container together with its anonymous volumes, or removes a network. Never
     * removes a named volume.
     */
    readonly removeDataRootResource?: (
      resource: DataRootResource,
      stillOrphaned: Effect.Effect<boolean>,
    ) => Effect.Effect<DataRootResourceRemoval, ProviderError>;
    /**
     * Read-only inventory of dangling anonymous volumes and untagged image chains in the provider's
     * own private runtime storage. Never starts or repairs the runtime. Present exactly when
     * `capabilities.privateStorageReclaim` is true.
     */
    readonly inspectReclaimableStorage?: (options: {
      readonly detail: "summary" | "full";
      readonly sizes: boolean;
    }) => Effect.Effect<ReclaimableStorageInventory, ProviderError>;
    /**
     * Re-verifies private runtime placement and identity, then removes exactly the approved items
     * by their native ids. Returns unverified and removes nothing when placement or identity changed.
     */
    readonly removeReclaimableStorage?: (
      items: ReadonlyArray<ReclaimableStorageItem>,
      expected: EngineIdentity,
    ) => Effect.Effect<ReclaimableStorageRemoval, ProviderError>;
    /**
     * Inspect the host read-only and propose the host changes setup needs. Never mutates the
     * host, downloads, or prompts. Absent means the provider needs no host changes.
     */
    readonly planHostChanges?: (
      options: ProviderSetupInspectOptions,
    ) => Effect.Effect<ReadonlyArray<HostChangeProposal>, ProviderError>;
    readonly setup: (
      options: ProviderSetupOptions,
    ) => Effect.Effect<void, ProviderError | HostChangeApplyError, Scope.Scope>;
    /** Ensure a selected provider runtime is reachable before host-dependent planning. */
    readonly ensureReady?: Effect.Effect<void, ProviderError>;
    readonly getStatus: Effect.Effect<ProviderStatus, ProviderError>;
    readonly getVersions: Effect.Effect<ProviderVersions, ProviderError>;
    /** Published TCP ports already bound inside the provider host. This probe is read-only and never starts a runtime. */
    readonly occupiedPublishPorts?: (
      ports: ReadonlyArray<PortNumber>,
    ) => Effect.Effect<ReadonlyArray<PortNumber>, ProviderError>;

    /** Published ports whose guest DNAT claims all target this running container. Optional on split-host providers. */
    readonly matchingPublishPorts?: (
      containerId: string,
      ports: ReadonlyArray<PortNumber>,
    ) => Effect.Effect<ReadonlyArray<PortNumber>, ProviderError>;
    /** Opens a private provider-guest socket to a loopback host-proxy worker for the caller scope. */
    readonly openHostProxyBridge?: (
      input: HostProxyBridgeInput,
    ) => Effect.Effect<
      HostProxyBridgeResult & { readonly exited: Promise<number> },
      ProviderError,
      Scope.Scope
    >;
    /** Delivers the named agent socket through provider-owned resources released with the caller scope. */
    readonly openAgentSocketBridge?: (
      input: AgentSocketBridgeInput,
    ) => Effect.Effect<AgentSocketBridgeResult, ProviderError, Scope.Scope>;

    readonly buildArtifact: (
      spec: ArtifactBuildRequest,
    ) => Effect.Effect<ProviderArtifactRef, ProviderError, Scope.Scope>;
    readonly pullArtifact: (spec: ArtifactPullSpec) => Effect.Effect<PulledArtifact, ProviderError>;
    /**
     * The runtime's own copy of an image, or `undefined` when it has none for that platform, as
     * `pullArtifact` would report it. Only reads: never contacts a registry, and never starts,
     * repairs, or prepares the runtime, unlike `pullArtifact` with any policy.
     */
    readonly findArtifact: (
      spec: ArtifactLookupSpec,
    ) => Effect.Effect<PulledArtifact | undefined, ProviderError>;
    /**
     * Removes exactly the requested image ref or ID. With pruneParents, the runtime may also reclaim
     * dangling parents; otherwise parent pruning is disabled. Never forces and never starts a runtime.
     * A container conflict is reported as `in-use` with container names; a missing image is `absent`.
     */
    readonly removeArtifact: (
      request: ArtifactRemovalRequest,
    ) => Effect.Effect<ArtifactRemoval, ProviderError>;
    /**
     * Lists images whose labels all match, like the engine's default image listing: tagged images and
     * dangling untagged leaves, never parents that still have children. A build store's label also
     * selects an unlabeled image that still holds one of the store's temporary build names, listed with
     * those names only. Never starts a runtime;
     * an unreachable runtime fails with ProviderUnavailableError.
     */
    readonly listArtifacts: (
      selector: ArtifactSelector,
    ) => Effect.Effect<ReadonlyArray<ArtifactListing>, ProviderUnavailableError | ProviderInternalError>;

    /** Read prior accelerated mount ownership before a planned fallback can change app mounts. */
    readonly inspectAppliedFileSync?: (
      plan: AppPlanBase,
    ) => Effect.Effect<AppliedFileSyncInspection, ProviderError>;
    /** Prepare verified accelerated mount targets before app containers start. Providers implementing this must also implement inspectAppliedFileSync. Targets outlive a failed start; the next start resumes them. */
    readonly prepareFileSyncTargets?: (plan: AppPlanBase) => Effect.Effect<
      {
        readonly targets: ReadonlyArray<PreparedFileSyncTarget>;
      },
      ProviderError
    >;
    /** Check local support and fingerprint the recorded generations for confirmation. Never starts a runtime or authorizes removal. */
    readonly inspectRecordedFileSyncDisposal?: (
      app: AppRef,
      targets: ReadonlyArray<{ readonly service: string; readonly mountKey: string }>,
      runtimeObserved: boolean,
    ) => Effect.Effect<{ readonly supported: boolean; readonly identity: string }, ProviderError>;
    /**
     * Verify every journal target against provider receipts without mutating resources.
     * After writers and sessions stop, the returned effect rechecks those same generations,
     * disposes them and returns the number of data volumes removed. Missing proof must fail.
     */
    readonly prepareRecordedFileSyncDisposal?: (input: {
      readonly app: AppRef;
      readonly targets: ReadonlyArray<{
        readonly service: string;
        readonly mountKey: string;
        readonly volumeName: string;
      }>;
    }) => Effect.Effect<Effect.Effect<number, ProviderError>, ProviderError>;
    /** Verify retained writers are stopped, or absent before disposing their sync targets. */
    readonly quiesceRetainedFileSync?: (input: {
      readonly plan: AppPlanBase;
      readonly containers: ContainerDisposition;
    }) => Effect.Effect<RetainedFileSyncQuiescence, ProviderError>;
    /** Remove verified prepared sync resources after durable sessions are disposed. */
    readonly disposeFileSyncTargets?: (plan: AppPlanBase) => Effect.Effect<void, ProviderError>;

    readonly apply: (
      plan: AppPlan,
      options: ApplyOptions,
    ) => Effect.Effect<
      ApplyResult,
      ProviderError | ExecutionPolicyError | ExecutionSessionClosedError,
      Scope.Scope
    >;
    /**
     * What `apply` would do to each service's container now, by the decision `apply` itself makes.
     * Lists and inspects containers; never writes, pulls, builds, or starts a stopped runtime. An
     * answer other than `undecided` MUST match what `apply` then does with the same plan. The one
     * exception is a host port that something takes before `apply` publishes it (`host-port`).
     */
    readonly previewApply?: (
      plan: AppPlan,
      options: PreviewApplyOptions,
    ) => Effect.Effect<
      Readonly<Record<string, ServiceChangePreview>>,
      ProviderError | ExecutionPolicyError | ExecutionSessionClosedError
    >;
    /**
     * Describe, without values, the container create request `apply` would send for one service of
     * an unprepared desired plan, or why it cannot be lowered. Pure: no engine calls, image reads,
     * secret resolution, or writes. Absent means the provider cannot describe its requests.
     */
    readonly describeCreateConfig?: (plan: AppPlan, service: ServicePlan) => ProviderServiceCreateConfig;
    readonly restart: (target: ServiceSelector) => Effect.Effect<void, ProviderError>;
    /**
     * Make the selected service's container a member of exactly the private networks of `apps`, each
     * with exactly `aliases`, from one inspect of its container: join where missing, then reconnect
     * an attachment whose aliases differ with a plain connect, so no address is persisted, then leave
     * every other Lando app network it is on. Each network is handled on its own: a refused step is
     * reported in the result and the rest still converge. Never recreates a container, never creates
     * a network, and never touches a network the service's own plan attaches it to. A missing
     * container or app network is skipped. Present only with `capabilities.appNetworkAttach`.
     */
    readonly reconcileAppNetworks?: (
      target: ServiceSelector,
      apps: ReadonlyArray<AppPlanBase>,
      aliases: ReadonlyArray<string>,
    ) => Effect.Effect<AppNetworkReconcile, ProviderError>;
    readonly resume?: (
      target: ServiceSelector,
      identity: ServiceRuntimeIdentity,
    ) => Effect.Effect<void, ProviderError>;
    readonly suspend?: (
      target: ServiceSelector,
      identity: ServiceRuntimeIdentity,
    ) => Effect.Effect<void, ProviderError>;
    readonly waitForExit: (
      target: ServiceSelector,
      options?: WaitForExitOptions,
    ) => Effect.Effect<ServiceExitResult, ProviderError, Scope.Scope>;
    /**
     * Brings down every container the app's services own: planned names inspected with adoption
     * receipts plus owned containers still carrying an earlier name, deduplicated by native id.
     * `stop` stops each one and keeps containers, networks, volumes, and applied state. `remove`
     * deletes containers and networks, volumes as requested, and forgets applied state unless
     * `removeState` is false. With no plan given and none applied, the outcome is `no-op`.
     */
    readonly bringDown: (
      target: AppSelector,
      options: BringDownOptions,
    ) => Effect.Effect<BringDownOutcome, ProviderError>;
    /**
     * Stops, or stops and removes, the single container behind one observation this provider
     * reported from `list`. The container is addressed by its native id, never by a plan: the app's
     * applied state is read only to refuse an unreadable record and to learn the data root, and the
     * container's live labels must prove the observed app, root, service, provider, and data root
     * before anything changes. An observation carrying no container id is `absent`.
     */
    readonly bringDownObserved: (
      observed: ServiceRuntimeInfo,
      containers: ContainerDisposition,
    ) => Effect.Effect<ObservedBringDown, ProviderError>;
    /** Stop app writers while keeping accelerated mount targets available for a final sync flush. */
    readonly quiesceForFileSync?: (
      target: AppSelector,
    ) => Effect.Effect<FileSyncQuiesceResult, ProviderError>;

    /**
     * Reads what the app's existing service containers hold that can be secret, so output can be
     * redacted when no plan at hand created them and no secret source is available.
     *
     * Reads each requested container, and every other one whose creation labels name a secret
     * variable or file. A requested container that cannot be read fails the call; another one that
     * cannot be read contributes what could be read of it. An absent container contributes nothing.
     * Only containers of the app's id and of the plan's app root and data root count (without a plan,
     * of the requested container's), except that the container a requested service's name addresses is
     * read whoever owns it, because `exec` and `logs` address it by that name.
     *
     * Costs one listing, and at most one inspection per container read. Never starts a runtime or a
     * container, changes a resource, or reads a secret source. Failures are typed, sanitized
     * ProviderErrors without response bodies.
     */
    readonly readContainerSecrets: (
      target: AppSelector,
      request: ContainerSecretsRequest,
    ) => Effect.Effect<ReadonlyArray<ContainerSecrets>, ProviderError>;
    readonly exec: (target: ExecTarget, command: CommandSpec) => Effect.Effect<ExecResult, ProviderError>;
    readonly execStream: (
      target: ExecTarget,
      command: CommandSpec,
    ) => Stream.Stream<ExecChunk, ProviderError, Scope.Scope>;
    /**
     * Runs a command in a temporary container created from one planned service's image, mounts,
     * environment, and user, then removes it. The service's own process, ports, healthcheck, and
     * network aliases are left out, and no service container is created or started. Creates missing
     * planned volumes the service mounts. Present exactly when `capabilities.ephemeralServiceRun`.
     */
    readonly runEphemeralService?: (
      target: EphemeralServiceTarget,
      command: CommandSpec,
    ) => Stream.Stream<
      ExecChunk,
      ProviderError | ExecutionPolicyError | ExecutionSessionClosedError,
      Scope.Scope
    >;
    readonly run: (spec: EphemeralRunSpec) => Effect.Effect<ExecResult, ProviderError, Scope.Scope>;
    readonly runStream: (spec: EphemeralRunSpec) => Stream.Stream<ExecChunk, ProviderError, Scope.Scope>;
    readonly logs: (target: LogTarget, options: LogOptions) => Stream.Stream<LogChunk, ProviderError>;
    readonly inspect: (target: ServiceSelector) => Effect.Effect<ServiceRuntimeInfo, ProviderError>;
    readonly list: (filter: ListFilter) => Effect.Effect<ReadonlyArray<ServiceRuntimeInfo>, ProviderError>;

    /**
     * Captures a native volume snapshot. Requires the caller to hold the
     * physical-volume lock for the source; DataMover is the caller that does.
     */
    readonly snapshotVolume: (
      spec: VolumeSnapshotSpec,
    ) => Effect.Effect<VolumeSnapshotRef, ProviderError, Scope.Scope>;
    /** GC disables startup/repair. If supplied, the approved engine must be verified before deletion or absence. */
    readonly removeVolumeSnapshot: (
      snapshot: VolumeSnapshotRef,
      options?: { readonly startRuntime?: boolean; readonly expectedEngine?: EngineIdentity },
    ) => Effect.Effect<void, ProviderError, Scope.Scope>;
    /** List native snapshot images without consulting a host snapshot index. */
    readonly listVolumeSnapshots?: () => Effect.Effect<ReadonlyArray<VolumeSnapshotArtifact>, ProviderError>;
    /** Probe the exact native reference on one running engine. Fail on a replacement or uncertain absence. */
    readonly inspectVolumeSnapshot?: (
      snapshot: VolumeSnapshotRef,
    ) => Effect.Effect<VolumeSnapshotInspection, ProviderError>;
    /**
     * Restore a native snapshot into a target volume. `beforeCommit`, when given, runs
     * after staging and target verification and immediately before publication. `onCommit` is
     * called as soon as the new contents are in place, before the previous ones are removed.
     * Requires the caller to hold the physical-volume lock for the target; DataMover is the caller
     * that does.
     */
    readonly restoreVolume: <E = never>(
      spec: VolumeRestoreSpec,
      options?: { readonly beforeCommit?: Effect.Effect<void, E>; readonly onCommit?: () => void },
    ) => Effect.Effect<void, ProviderError | E, Scope.Scope>;
    /**
     * Streams the volume's contents as an uncompressed tar, excluding Lando's reserved
     * root entries. Requires the caller to hold the physical-volume lock for this
     * volume; DataMover is the caller that does.
     */
    readonly exportVolume: (ref: VolumeRef) => Stream.Stream<Uint8Array, ProviderError, Scope.Scope>;
    /**
     * Replaces the volume's contents in one operation: create a staging directory inside the
     * volume, unpack and validate `archive` in it or run `fill` on it, run `beforeCommit`, then
     * publish and dispose of the previous contents. A failure or interruption before publication
     * leaves the live contents unchanged and removes staging. `fill` needs the `volumeSubpath`
     * capability. Requires the caller to hold the physical-volume lock for the target; DataMover is
     * the caller that does.
     */
    readonly importVolume: <E, R>(
      spec: VolumeImportSpec<E, R>,
    ) => Effect.Effect<void, ProviderError | E, Scope.Scope | R>;
    /** With `requireComplete`, fail if the engine reports an incomplete inventory. */
    readonly listVolumes: (
      filter: VolumeFilter,
      options?: { readonly requireComplete?: true },
    ) => Effect.Effect<ReadonlyArray<VolumeInfo>, ProviderError>;
    /** Metadata-only lookup never runs a witness. Omitted presence means the engine could not establish it. */
    readonly locateVolume: (
      ref: VolumeRef,
      options?: { readonly metadataOnly?: boolean },
    ) => Effect.Effect<VolumeLocator, ProviderError>;
    /**
     * Every holder, including unmanaged and stopped containers. Fails if unknown. `idle` marks one
     * the engine lists as created, exited, or dead; without it, treat the container as executing.
     * Read-only unless the caller holds the exclusive volume lock and opts into stale helper cleanup.
     */
    readonly volumeHolders: (
      ref: VolumeRef,
      options?: { readonly reclaimStaleHelpers?: true },
    ) => Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly helper?: true;
        readonly idle?: true;
      }>,
      ProviderError
    >;
    readonly adoptDataRoot?: (
      plan: AppPlanBase,
      volumeWitness: (coordinationKey: string) => Effect.Effect<string | undefined, ProviderError>,
    ) => Effect.Effect<void, ProviderError>;
    readonly inspectResourceNames?: (
      query: DoctorResourceNameQuery,
    ) => Effect.Effect<ReadonlyArray<string>, ProviderError>;
    readonly observeVolume?: (
      target: ServiceSelector,
      destination: PortablePath,
    ) => Effect.Effect<VolumeInfo, ProviderError>;
    /**
     * Observe the mount on exactly the expected native container. Fail if that is no longer
     * the selected service's container; never fall back to unbound observation.
     */
    readonly observeBoundVolume?: (
      target: ServiceSelector & { readonly expectedContainerId: string },
      destination: PortablePath,
    ) => Effect.Effect<VolumeInfo, ProviderError>;
    readonly adoptVolume?: (
      target: ServiceSelector,
      destination: PortablePath,
    ) => Effect.Effect<VolumeInfo, ProviderError>;
    /**
     * A missing, replaced, or definitively held volume is an outcome, not a failure.
     * The caller holds the exclusive physical-volume lock.
     */
    readonly removeVolume: (
      ref: VolumeRef,
      expectedGeneration: VolumeIdentity["generation"],
    ) => Effect.Effect<VolumeRemovalOutcome, ProviderError>;
    readonly copyToService: (
      target: ExecTarget,
      spec: ServiceCopyInSpec,
    ) => Effect.Effect<void, ProviderError, Scope.Scope>;
    readonly copyFromService: (
      target: ExecTarget,
      spec: ServiceCopyOutSpec,
    ) => Stream.Stream<Uint8Array, ProviderError, Scope.Scope>;
    readonly exportArtifact: (
      ref: ProviderArtifactRef,
    ) => Stream.Stream<Uint8Array, ProviderError, Scope.Scope>;
    readonly importArtifact: (
      data: Stream.Stream<Uint8Array, ProviderError>,
    ) => Effect.Effect<ProviderArtifactRef, ProviderError, Scope.Scope>;
  }
>()("@lando/core/RuntimeProvider") {}

export interface OwnedResourcesCleanupOptions {
  readonly volumes: boolean;
  /** Restrict ownership-inventory cleanup to these app identities at a shared root. */
  readonly appIds?: ReadonlyArray<AppId>;
  readonly purgeCaches?: boolean;
  /**
   * Retire the selected apps' shared global-cache members without inspecting or deleting the
   * volumes, which other apps keep using. Ignored when `purgeCaches` removes them instead.
   */
  readonly releaseCaches?: boolean;
}

export type RuntimeProviderShape = RuntimeProvider["Service"];
