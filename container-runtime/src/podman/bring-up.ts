import { containerRedaction, plannedSecrets } from "@lando/redaction/container-values";
import { planRedactionValues } from "@lando/redaction/plan-values";
import { redactProviderError } from "@lando/redaction/provider-error";
import {
  FailureRoleAnnotation,
  annotateFailureRole,
  mapDefectCause,
  mapFailures,
  mergeFailure,
  unscopedFailureReason,
  withDeadline,
} from "@lando/sdk/command-result";
import type { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import {
  EnvironmentValueResolutionError,
  PlanReplanRequiredError,
  ProviderInternalError,
  ProviderUnavailableError,
  type PublishRefusal,
  ServiceExecError,
  ServiceStartError,
  type ServiceStartLogTail,
} from "@lando/sdk/errors";
import { PostServiceStartEvent, PreServiceStartEvent, commandWarningEvent } from "@lando/sdk/events";
import { runProbeDetailed } from "@lando/sdk/probe";
import {
  type AppPlanBase,
  type AppRef,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  BuildPrepareJob,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  DependencyEnvironmentJob,
  type EndpointPlan,
  type HostPlatform,
  LANDO_DATA_ROOT_LABEL,
  LANDO_SHARED_CROSS_APP_NETWORK,
  type ListenerObservation,
  ProviderId,
  type ServiceContainerChange,
  type ServiceDataVersionFinding,
  ServiceName,
  type ServiceNetworkAttachment,
  type ServicePlan,
  type VolumeCreationFact,
  classifyDataVersionRefusal,
  landoAppNetworkName,
  landoExternalNetworkNames,
  landoServiceNetworkAttachments,
  orderMounts,
} from "@lando/sdk/schema";
import type {
  ApplyOptions,
  ApplyResult,
  CommandSpec,
  EphemeralRunSpec,
  EventService,
  PreviewApplyOptions,
  ProviderError,
  ResolvedSecretFile,
  RuntimeProviderShape,
  ServiceChangePreview,
} from "@lando/sdk/services";
import {
  Cause,
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Option,
  Result,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { holdsSecretFiles } from "../app-secret-files.ts";
import { serviceProcessIntent } from "../command-supervision.ts";
import { prepareContainerHelperMounts, wantsServiceEnvironmentSnapshot } from "../container-helper-mount.ts";
import { removeRuntimeContainer } from "../container-removal.ts";
import { readOneContainerSecrets } from "../container-secrets.ts";
import {
  CREATE_CONFIG_LABEL,
  changedCreateSettings,
  createConfigDiffers,
  isSessionMountTarget,
} from "../create-fingerprint.ts";
import type { ServiceRunCreate } from "../data-plane.ts";
import { sharedNetworkLabels } from "../data-root-labels.ts";
import { type AdoptionReceipt, dataRootRefusal, decideDataRootOwnership } from "../data-root-ownership.ts";
import {
  dataVersionRemediation,
  incarnationLogSince,
  startupFailureLogLines,
  startupFailureLogLookback,
  startupLogsCommand,
  startupRetryCommand,
} from "../data-version-diagnostic.ts";
import { completionIntentServices } from "../dependency-gates.ts";
import { type LifecycleDialect, libpodLifecycleDialect } from "../dialect.ts";
import type {
  EngineHttpApi,
  EngineHttpRequest,
  EngineHttpResponse,
  ProviderErrorContext,
} from "../engine-api.ts";
import { missingApi, parseEngineJson } from "../engine-errors.ts";
import { imagePathVariables, withPathEntries } from "../environment-path-entries.ts";
import {
  literalServiceEnvironment,
  requireAssignableEnvironmentNames,
  requireCurrentCreationPlan,
} from "../environment-values.ts";
import {
  interruptOnAbort,
  unsupportedHealthcheckTarget,
  validateHealthcheckExecution,
} from "../healthcheck-attempt.ts";
import { validateDockerfileUser } from "../image-build-user.ts";
import { type ImageConfig, inspectImageConfig } from "../image-config.ts";
import { isProducedArtifact, producedImageMissing } from "../image-ensure.ts";
import { sameImageId, textField } from "../image-pull.ts";
import {
  type IncarnationSnapshot,
  compareIncarnations,
  confirmSameIncarnation,
  startedAtIsoMillis,
} from "../incarnation.ts";
import { PARKED_LABEL, PROVIDER_LABEL, VOLUME_INSTANCE_LABEL } from "../labels.ts";
import { listenerAuthorityAction, listenerDiagnostic } from "../listener-diagnostic.ts";
import { observeTcpListener } from "../listener-observation.ts";
import { SERVICE_LOG_TAIL_REPORT, redactedLogTail } from "../log-tail.ts";
import {
  containerOwnershipLabels,
  decodeNativeObservation,
  inspectOwnedNativeId,
  isSharedNetwork,
  verifiedNativeId,
} from "../native-ownership.ts";
import { parkedDependencyFinding } from "../parking.ts";
import {
  commonContainerLabels,
  fingerprintInspectPublishPorts,
  fingerprintPlannedPublishPorts,
  serviceContainerName,
} from "../plan.ts";
import { prepareEphemeralPrivateFileMounts, preparePrivateFileMounts } from "../private-file-mounts.ts";
import { classifyPublishRefusal } from "../publish-refusal.ts";
import { isRouteText, withRecordedRouteUrls } from "../recorded-route-urls.ts";
import {
  StartFailureLogRedactor,
  redactDetails,
  redactorFor,
  standaloneSecretsRedactor,
  withApiReason,
} from "../redact.ts";
import { hasSecretFiles, writeSecretFiles } from "../secret-files.ts";
import { seedBarrierFor, seedPreparationRefused } from "../seed-volume-preparation.ts";
import { secretLabels } from "../service-create-labels.ts";
import {
  type CreateUser,
  createNetworks,
  createUser,
  lowerServiceCreate,
  validateServiceCreates,
} from "../service-create-lowering.ts";
import { buildServiceCreateRequest } from "../service-create-request.ts";
import type { ServiceLoweringError } from "../service-lowering-error.ts";
import { compileServiceProbe } from "../service-probe.ts";
import {
  type ServicePublishProbe,
  classifyServicePublishHost,
  copyInspectHostPorts,
  createAssignedHostPorts,
  isHostPortBindRejection,
  prepareCreatePublishEndpoints,
  probeServicePublishBind,
  publishTransport,
  shouldProbeServicePublishPort,
} from "../service-publish-ports.ts";
import {
  type CompletionWaitResult,
  type DependencyExit,
  type DependencyUnavailableReason,
  type DependencyWatchResult,
  type HostProbeObservation,
  type UnscheduledDependency,
  runServiceStartSchedule,
} from "../service-start-schedule.ts";
import type { ShutdownIdentity } from "../shutdown-observation.ts";
import {
  DEPENDENCY_GATE_OPERATION,
  type StartFailure,
  type StartLogFindings,
  startFailureEvidence,
  startLogFindings,
} from "../start-failure.ts";
import {
  attemptStop,
  orPlannedStopGrace,
  retainedShutdownObservations,
  stopContainer,
} from "../stop-container.ts";
import { restartVerdict } from "../supervision.ts";
import { volumeCreationFact, volumeCreationLabels } from "../volume-creation.ts";
import {
  type VolumeWarning,
  authorChoosesStorage,
  authorMapsImageVolumes,
  createdVolumeWarnings,
  predecessorVolumes,
  replacedVolumeWarnings,
} from "../volume-lifetime.ts";
import { coherentVolumeOwnership, isGlobalCacheStore, volumeOwnershipLabels } from "../volume-ownership.ts";
import { initializeFreshVolumeRoots } from "../volume-root-init.ts";
import { waitNativeContainer } from "../wait-for-exit.ts";
import {
  ensureAuthoredNetwork,
  ensurePrivateNetwork,
  preflightExternalNetwork,
} from "./bring-up-networks.ts";
import {
  bringUpRecreateReasons,
  createConfigDrift,
  fingerprintIsOpen,
  inspectBindSources,
  inspectContainerLabels,
  inspectImageRef,
  inspectNetworkNames,
} from "./bring-up-recreate.ts";
import { type ExecOptions, exec, execStream } from "./exec.ts";
import { type StopGrace, stopGraceFromInspect } from "./inspect-stop.ts";
import { containerConsoleLogs } from "./logs.ts";
import { isNetworkConnected, networkConnectRequest } from "./network-connect.ts";
import { isUnstartedServiceContainer, seedServiceEnvironment } from "./seed-service-environment.ts";
import {
  type InspectedContainer,
  type ServiceChangeReads,
  decideServiceChange,
  decideServiceChanges,
  oneShotJobConsumers,
} from "./service-change.ts";
import {
  bringDownStaleServiceContainers,
  listLabeledServiceContainers,
  selectStaleServiceContainers,
} from "./stale-service-containers.ts";
import { startObservation } from "./start-observation.ts";

export { scratchLabelsForPlan } from "../labels.ts";

type EventPublisher = Pick<Context.Service.Shape<typeof EventService>, "publish">;
type BringUpError = ProviderError | ExecutionPolicyError | ExecutionSessionClosedError;

/**
 * Neutral fallback used whenever a host has not installed a provider-specific
 * {@link BringUpOptions.startFailureRemediation} hook, or the hook declines a
 * failure by returning `undefined`.
 */
export const APPLY_REMEDIATION =
  "Fix the reported error, then run `lando start`; it reuses what this attempt created. Run `lando doctor` if the failure persists.";

export const GLOBAL_APPLY_REMEDIATION =
  "Fix the error above, then run `lando global:start` to retry the global services. Run `lando doctor` if the failure persists.";

export const SCRATCH_APPLY_REMEDIATION =
  "Fix the reported error, then retry the scratch command. Run `lando doctor` if the failure persists.";

const isScratchPlan = (plan: AppPlanBase): boolean => plan.extensions["@lando/core/scratch"] !== undefined;

const applyRemediationFor = (plan: AppPlanBase): string =>
  plan.id === "global"
    ? GLOBAL_APPLY_REMEDIATION
    : isScratchPlan(plan)
      ? SCRATCH_APPLY_REMEDIATION
      : APPLY_REMEDIATION;

export const unscheduledDependencyRemediation = (plan: AppPlanBase, dependency: string): string =>
  plan.id === "global"
    ? `Run \`lando global:start\` to start dependency ${dependency}, then retry.`
    : isScratchPlan(plan)
      ? `Run \`${startupLogsCommand(plan, dependency)}\` to see why dependency ${dependency} stopped, then retry the scratch command.`
      : `Run \`lando start -s ${dependency}\` to start dependency ${dependency}, or \`lando start\` to start the whole app, then retry.`;

export const dependencyGateRemediation = (plan: AppPlanBase, dependency: string): string => {
  const logs = startupLogsCommand(plan, dependency);
  const start = startupRetryCommand(plan);
  const retry = start === undefined ? "retry the scratch command" : `run \`${start}\` again`;
  const job = plan.services[ServiceName.make(dependency)]?.extensions[DEPENDENCY_ENVIRONMENT_EXTENSION_KEY];
  if (Schema.is(DependencyEnvironmentJob)(job) && job.inputs !== undefined)
    return `Run \`${logs}\`, fix ${job.inputs}, then ${retry}.`;
  const prepare = plan.services[ServiceName.make(dependency)]?.extensions[BUILD_PREPARE_JOB_EXTENSION_KEY];
  if (Schema.is(BuildPrepareJob)(prepare))
    return `Run \`${logs}\` to see which services.${prepare.consumer}.build.prepare step failed, fix it, then ${retry}.`;
  if (plan.id === "global" || isScratchPlan(plan))
    return `Run \`${logs}\` to diagnose dependency ${dependency}, fix it, then ${retry}.`;
  return `Run \`${logs}\` to diagnose dependency ${dependency}, fix it, then run \`lando start\`; it reuses what this attempt created.`;
};

const ABSENT: InspectedContainer = {
  exists: false,
  running: false,
  publishFingerprint: "",
  bindSources: undefined,
  networkNames: undefined,
};

/**
 * `startedIdentity` is the ownership-verified native id this start owns (create 201
 * body, 409 ownership read, or the already-verified reuse id). Gated services start
 * by that id and post-start-inspect by planned name must still resolve to it.
 */
interface StartResult {
  readonly changed: boolean;
  readonly gateBlocked?: true;
  readonly startedIdentity?: string;
  readonly startedIncarnation?: IncarnationSnapshot;
  readonly dependencyUnavailable?: { readonly reason: DependencyUnavailableReason };
  readonly continuationFailure?: {
    readonly dependency: ServiceName;
    readonly error: ServiceStartError;
  };
  readonly continuationCause?: Cause.Cause<BringUpError>;
  readonly startFailure?: StartFailure;
}

const startFailureOf = (observed: ReturnType<typeof startObservation>): StartFailure => ({
  status: observed.status === "exited" || observed.status === "dead" ? observed.status : "not-running",
  ...("exitCode" in observed && observed.exitCode !== undefined ? { exitCode: observed.exitCode } : {}),
  ...("since" in observed && observed.since !== undefined ? { since: observed.since } : {}),
  ...("restartCount" in observed && observed.restartCount !== undefined
    ? { restartCount: observed.restartCount }
    : {}),
});

/** The incarnation a failed start left behind, when the container exited or died. */
const startFailureExit = (failure: StartFailure, containerId: string): DependencyExit | undefined => {
  const incarnation = {
    containerId,
    ...(failure.since === undefined ? {} : { since: failure.since }),
    ...(failure.restartCount === undefined ? {} : { restartCount: failure.restartCount }),
  };
  switch (failure.status) {
    case "not-running":
      return undefined;
    case "dead":
      return { status: "dead", ...incarnation };
    case "exited":
      return {
        status: "exited",
        ...incarnation,
        ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }),
      };
  }
};

/**
 * Provider-supplied remediation for a bring-up failure; `undefined` keeps the
 * neutral default. `service` is absent for app-scoped steps such as network
 * creation, whose failures still deserve provider-specific diagnosis.
 */
export type StartFailureRemediation = (input: {
  readonly service?: string;
  readonly operation: string;
  readonly message: string;
  readonly details?: unknown;
  readonly publishRefusal?: PublishRefusal;
}) => string | undefined;

export interface BringUpOptions {
  readonly adoptionReceipts?: readonly AdoptionReceipt[];
  readonly executeReadinessAttempt?: ApplyOptions["executeReadinessAttempt"];
  readonly continueHealthyDependency?: ApplyOptions["continueHealthyDependency"];
  readonly api?: EngineHttpApi;
  readonly ctx: ProviderErrorContext;
  readonly resolveContainerHelper?: ExecOptions["resolveContainerHelper"];
  readonly helperTarget?: ExecOptions["helperTarget"];
  readonly crunExecDenied?: ExecOptions["crunExecDenied"];
  readonly dialect?: LifecycleDialect;
  readonly ensureImage?: (input: {
    readonly service: ServicePlan;
    readonly ref: string;
    readonly force: boolean;
  }) => Effect.Effect<string | undefined, ProviderError>;
  readonly eventService?: EventPublisher;
  readonly retryCreateOnMissingImage?: boolean;
  readonly signal?: AbortSignal;
  readonly reconcile?: boolean;
  readonly startFailureRemediation?: StartFailureRemediation;
  readonly resolveServiceEnvironment?: ApplyOptions["resolveServiceEnvironment"];
  readonly resolveSecretFiles?: ApplyOptions["resolveSecretFiles"];
  readonly onVolumeCreated?: ApplyOptions["onVolumeCreated"];
  readonly endpointNamespace?: string;
  readonly locateVolume?: RuntimeProviderShape["locateVolume"];
  readonly platform?: HostPlatform;
  readonly daemonUrl?: string;
  readonly probeBind?: ServicePublishProbe;
  readonly completionPlan?: AppPlanBase;
  readonly activationServices?: ApplyOptions["activationServices"];
  readonly userDataRoot?: string | undefined;
}

interface BringUpDeps {
  readonly api: EngineHttpApi;
  readonly options: BringUpOptions;
  readonly remediation: string;
  readonly creationEnvironments: Map<string, Readonly<Record<string, string>>>;
  /** Secret files each service about to start gets, resolved once per bringUp. */
  readonly secretFiles: Map<string, ReadonlyArray<ResolvedSecretFile>>;
  /** Whether each stopped container, by native id, holds other secret files than its service gets now. */
  readonly secretFileChanges: Map<string, boolean>;
  readonly changes: Map<string, ServiceContainerChange>;
  readonly networkIds: Map<string, string>;
  /** The exited or dead incarnation behind a direct start failure, so its log capture can bound to that run. */
  readonly startExits: Map<string, DependencyExit>;
  /** Cached once per bringUp; never construct per failure/inspect line. */
  readonly redactor: ReturnType<typeof redactorFor>;
  /** Services whose image this bringUp has already ensured, with the id the engine reported. */
  readonly ensuredImages: Map<string, string | undefined>;
  /** Service and path pairs this bringUp already warned about. */
  readonly warnedVolumes: Set<string>;
}

const creationEligibility = (plan: AppPlanBase, service?: ServicePlan) =>
  Effect.try({
    try: () => {
      requireCurrentCreationPlan(plan);
      if (service !== undefined) requireAssignableEnvironmentNames(plan, service);
    },
    catch: (error) => {
      if (error instanceof PlanReplanRequiredError) return error;
      throw error;
    },
  });

const prepareCreationEnvironment = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  plan: AppPlanBase,
  service: ServicePlan,
): Effect.fn.Return<Readonly<Record<string, string>>, BringUpError> {
  const prepared = deps.creationEnvironments.get(service.name);
  if (prepared !== undefined) return prepared;
  yield* creationEligibility(plan, service);
  const environment = yield* deps.options.resolveServiceEnvironment === undefined
    ? Effect.try({
        try: () => literalServiceEnvironment(service),
        catch: (error) => {
          if (error instanceof EnvironmentValueResolutionError) return error;
          throw error;
        },
      })
    : deps.options.resolveServiceEnvironment(service);
  deps.creationEnvironments.set(service.name, environment);
  return environment;
});

/** The current content of the service's secret files. Resolve before changing anything the start needs. */
const prepareSecretFiles = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  service: ServicePlan,
): Effect.fn.Return<ReadonlyArray<ResolvedSecretFile>, BringUpError> {
  if (!hasSecretFiles(service)) return [];
  const prepared = deps.secretFiles.get(service.name);
  if (prepared !== undefined) return prepared;
  if (deps.options.resolveSecretFiles === undefined)
    return yield* new EnvironmentValueResolutionError({
      reason: "unresolved-binding",
      message: `Service ${service.name} has secret files that no one resolved.`,
      remediation: "Provide the secret file resolver before starting this service.",
    });
  const files = yield* deps.options.resolveSecretFiles(service);
  deps.secretFiles.set(service.name, files);
  return files;
});

/**
 * Whether a container that ran before has to be replaced, because it holds other secret files than its
 * service gets now. A container keeps one set of values for its whole life, so its log can be masked.
 * A running container is never compared.
 */
const secretFilesChanged = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  service: ServicePlan,
  inspected: InspectedContainer,
): Effect.fn.Return<boolean, BringUpError> {
  if (!hasSecretFiles(service) || !inspected.exists || inspected.running) return false;
  if (isUnstartedServiceContainer(inspected.body)) return false;
  const id = containerIdOf(inspected.body);
  if (id === undefined) return true;
  const known = deps.secretFileChanges.get(id);
  if (known !== undefined) return known;
  const files = yield* prepareSecretFiles(deps, service);
  const changed = !(yield* holdsSecretFiles(
    deps.api,
    deps.options.ctx,
    { container: id, service: service.name },
    files,
  ));
  deps.secretFileChanges.set(id, changed);
  return changed;
});

/**
 * Every start apply issues goes through here, so none runs without its secrets. Files go only into a
 * container that never started. A restart outside apply keeps the container, and with it its values.
 */
const deliverSecretFiles = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  service: ServicePlan,
  identity: string | undefined,
) {
  if (!hasSecretFiles(service)) return;
  const operation = "bringUp.secretFiles";
  const files = yield* prepareSecretFiles(deps, service);
  // Never write by the reusable container name.
  if (identity === undefined)
    return yield* podmanFailure(deps, {
      service,
      operation,
      message: "The container engine did not identify the container its secret files go into.",
    });
  const inspected = yield* inspectContainer(deps, identity);
  if (inspected.exists && !isUnstartedServiceContainer(inspected.body)) {
    if (!(yield* secretFilesChanged(deps, service, inspected))) return;
    // Another process created and ran this container after apply looked for one.
    return yield* podmanFailure(deps, {
      service,
      operation,
      message: `A container for ${service.name} appeared while Lando was creating one, and it holds other secret files.`,
      remediation: "Run the same command again, so Lando replaces that container.",
    });
  }
  yield* writeSecretFiles({
    container: identity,
    files,
    request: (input) => request(deps, input),
    failure: (message, remediation) =>
      podmanFailure(deps, {
        service,
        operation,
        message,
        ...(remediation === undefined ? {} : { remediation }),
      }),
  });
});

interface StartFailureInput {
  readonly service: ServicePlan;
  readonly operation: string;
  readonly message: string;
  readonly details?: unknown;
  readonly publishBody?: string;
  readonly cause?: unknown;
  readonly logTail?: ServiceStartLogTail;
  readonly listener?: ListenerObservation;
  readonly dataVersion?: ServiceDataVersionFinding;
  readonly remediation?: string;
}

const appRef = (plan: AppPlanBase): AppRef => ({
  kind: "user",
  id: plan.id,
  root: plan.root,
});

const containerName = (plan: AppPlanBase, service: ServicePlan) => serviceContainerName(plan, service.name);

const containerRunning = (body: object): boolean => {
  const state = Reflect.get(body, "State");
  if (typeof state !== "object" || state === null) return false;
  return Reflect.get(state, "Running") === true || Reflect.get(state, "Status") === "running";
};

const containerIdOf = (body: unknown): string | undefined => {
  const id = typeof body === "object" && body !== null ? Reflect.get(body, "Id") : undefined;
  return typeof id === "string" && id !== "" ? id : undefined;
};

const podmanFailure = (deps: BringUpDeps, input: StartFailureInput) => {
  const redactor = deps.redactor;
  const publishRefusal =
    input.publishBody === undefined
      ? undefined
      : classifyPublishRefusal(input.publishBody, createAssignedHostPorts(input.service.endpoints));
  const publishFields = publishRefusal === undefined ? {} : { publishRefusal };
  const message = withApiReason(input.message, input.details, redactor);
  const providerRemediation =
    input.dataVersion === undefined
      ? deps.options.startFailureRemediation?.({
          service: String(input.service.name),
          operation: input.operation,
          message,
          ...(input.details === undefined ? {} : { details: input.details }),
          ...publishFields,
        })
      : undefined;
  const ports = publishRefusal?.hostPorts.join(", ");
  const singular = publishRefusal?.hostPorts.length === 1;
  const remediation =
    providerRemediation ??
    input.remediation ??
    (publishRefusal === undefined
      ? deps.remediation
      : {
          occupied: singular
            ? `Host port ${ports} is already in use. Free it or publish another port, then retry.`
            : `Host ports ${ports} are already in use. Free them or publish other ports, then retry.`,
          "permission-denied": `The container engine is not allowed to publish host port${singular ? "" : "s"} ${ports}. Publish a port it allows, then retry.`,
        }[publishRefusal.reason]);
  return new ServiceStartError({
    providerId: input.service.provider,
    operation: input.operation,
    service: input.service.name,
    message,
    remediation,
    ...(input.details === undefined ? {} : { details: redactDetails(input.details, redactor) }),
    ...(input.cause === undefined ? {} : { cause: input.cause }),
    ...(input.logTail === undefined ? {} : { logTail: input.logTail }),
    ...(input.listener === undefined ? {} : { listener: input.listener }),
    ...(input.dataVersion === undefined ? {} : { dataVersion: input.dataVersion }),
    ...publishFields,
  });
};

const request = (
  deps: BringUpDeps,
  input: EngineHttpRequest,
): Effect.Effect<EngineHttpResponse, ProviderUnavailableError | ProviderInternalError> =>
  deps.api.request === undefined
    ? Effect.fail(missingApi(deps.options.ctx, "bringUp"))
    : deps.api.request(input);

const inspectContainer = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  name: string,
): Effect.fn.Return<InspectedContainer, ProviderUnavailableError | ProviderInternalError> {
  const response = yield* request(deps, {
    method: "GET",
    path: `/containers/${encodeURIComponent(name)}/json`,
  });
  if (response.status === 404) return ABSENT;
  if (response.status < 200 || response.status >= 300) {
    yield* Effect.fail(
      new ProviderUnavailableError({
        providerId: deps.options.ctx.providerId,
        operation: "bringUp.inspect",
        message: withApiReason(
          `provider-${deps.options.ctx.providerId} inspect failed with HTTP ${response.status}.`,
          {
            status: response.status,
            body: response.body,
          },
          deps.redactor,
        ),
        details: redactDetails({ name, status: response.status, body: response.body }, deps.redactor),
        remediation: deps.remediation,
      }),
    );
  }
  const body = yield* parseEngineJson(response, deps.options.ctx, "bringUp.inspect", {
    details: redactDetails({ status: response.status, body: response.body }, deps.redactor),
    remediation: deps.remediation,
  });
  if (typeof body !== "object" || body === null || !("State" in body)) {
    return {
      exists: true,
      running: false,
      publishFingerprint: fingerprintInspectPublishPorts(body),
      bindSources: inspectBindSources(body),
      networkNames: inspectNetworkNames(body),
      labels: inspectContainerLabels(body),
      imageId: textField(body, "Image"),
      body,
    };
  }
  return {
    exists: true,
    running: containerRunning(body),
    publishFingerprint: fingerprintInspectPublishPorts(body),
    bindSources: inspectBindSources(body),
    networkNames: inspectNetworkNames(body),
    labels: inspectContainerLabels(body),
    imageRef: inspectImageRef(body),
    imageId: textField(body, "Image"),
    body,
  };
});

/** In-apply lowering failure: provider entry already refused the incoming plan's own values. */
const loweringStartFailure = (deps: BringUpDeps, service: ServicePlan, error: ServiceLoweringError) =>
  podmanFailure(deps, {
    service,
    operation: error.fragment === "compose" ? "bringUp.knobs" : "bringUp.create",
    message: error.message,
    remediation: error.remediation,
    details: { service: service.name, field: error.field, ...error.details },
  });

/** The ports a stopped container was created with; its network settings no longer list them. */
const hostConfigOf = (body: unknown) =>
  typeof body === "object" && body !== null && "HostConfig" in body
    ? { HostConfig: body.HostConfig }
    : undefined;

/** What this apply decides from. Its plan has settled every fact, so no answer is undecided. */
const serviceChangeReads = (
  deps: BringUpDeps,
  plan: AppPlanBase,
  inspect: (service: ServicePlan) => Effect.Effect<InspectedContainer, ProviderError>,
): ServiceChangeReads<BringUpError> => ({
  plan,
  reconcile: deps.options.reconcile === true,
  afterStop: false,
  openFacts: () => [],
  inspect,
  recreateReasons: (service, inspected) =>
    Effect.fromResult(
      Result.mapError(bringUpRecreateReasons(plan, service, inspected), (error) =>
        loweringStartFailure(deps, service, error),
      ),
    ),
  secretFilesChanged: (service, inspected) => secretFilesChanged(deps, service, inspected),
  openStartFacts: () => Effect.succeed([]),
});

const ensureNetwork = (
  deps: BringUpDeps,
  name: string,
  plan: AppPlanBase,
): Effect.Effect<string | undefined, ProviderError> => {
  const driver =
    (plan.networking?.perAppBridge?.name === name ? plan.networking.perAppBridge.driver : undefined) ??
    "bridge";
  const preferredBridge =
    (deps.options.dialect ?? libpodLifecycleDialect).engine === "libpod" &&
    landoAppNetworkName(plan) === name &&
    !isSharedNetwork(plan, name);
  const createFailure = (response: EngineHttpResponse) => {
    const details = { status: response.status, body: response.body };
    const message = withApiReason(
      `provider-${deps.options.ctx.providerId} network create failed with HTTP ${response.status}.`,
      details,
      deps.redactor,
    );
    return new ProviderUnavailableError({
      providerId: deps.options.ctx.providerId,
      operation: "bringUp.network",
      message,
      details: redactDetails(details, deps.redactor),
      remediation:
        deps.options.startFailureRemediation?.({ operation: "bringUp.network", message, details }) ??
        deps.remediation,
    });
  };
  const create = (labels?: Readonly<Record<string, string>>) =>
    creationEligibility(plan).pipe(
      Effect.andThen(() =>
        request(deps, {
          method: "POST",
          path: preferredBridge ? "/libpod/networks/create" : "/networks/create",
          body: preferredBridge
            ? { name, driver, dns_enabled: true, options: { metric: "50" }, labels }
            : { Name: name, Driver: driver, ...(labels === undefined ? {} : { Labels: labels }) },
        }),
      ),
    );
  const sharedDataRoot = isSharedNetwork(plan, name) ? plan.identity?.dataRoot : undefined;
  if (!isSharedNetwork(plan, name) || sharedDataRoot !== undefined) {
    return ensurePrivateNetwork(
      (input) => request(deps, input),
      {
        plan,
        name,
        driver,
        create,
        createFailure,
        adoptionReceipts: deps.options.adoptionReceipts,
        ...(sharedDataRoot === undefined
          ? {}
          : { sharedDataRoot, labels: sharedNetworkLabels(sharedDataRoot) }),
      },
      deps.options.ctx,
    );
  }
  return request(deps, { method: "GET", path: `/networks/${encodeURIComponent(name)}` }).pipe(
    Effect.flatMap((inspectResponse) => {
      if (inspectResponse.status === 200) return Effect.void;
      return create().pipe(
        Effect.flatMap((response) =>
          response.status === 200 || response.status === 201 || response.status === 409
            ? Effect.void
            : Effect.fail(createFailure(response)),
        ),
      );
    }),
    Effect.as(undefined),
  );
};

export const podmanVolumeCreationLabels = (
  plan: AppPlanBase,
  store: AppPlanBase["stores"][number],
): Readonly<Record<string, string>> => ({
  ...volumeCreationLabels(plan, store),
  [PROVIDER_LABEL]: plan.provider,
});

const ensureVolume = (
  deps: BringUpDeps,
  plan: AppPlanBase,
  store: AppPlanBase["stores"][number],
): Effect.Effect<readonly VolumeCreationFact[], ProviderError> =>
  Effect.gen(function* () {
    if (plan.valueModel !== 1) {
      const observed = yield* request(deps, {
        method: "GET",
        path: `/volumes/${encodeURIComponent(store.name)}`,
      });
      if (observed.status === 200) return [];
      yield* creationEligibility(plan);
    }
    const labels = podmanVolumeCreationLabels(plan, store);
    return yield* request(deps, {
      method: "POST",
      path: "/volumes/create",
      body: {
        Name: store.name,
        Labels: labels,
      },
    }).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (response) {
          if (
            (response.status === 200 || response.status === 201 || response.status === 409) &&
            plan.identity?.dataRoot !== undefined &&
            !isGlobalCacheStore(store)
          ) {
            const fact = volumeCreationFact({ body: response.body, name: store.name, labels });
            if (response.status !== 409 && fact.length > 0) return fact;
            const inspected = yield* request(deps, {
              method: "GET",
              path: `/volumes/${encodeURIComponent(store.name)}`,
            });
            const observed = inspected.status === 200 ? decodeNativeObservation(inspected.body) : undefined;
            const actual = observed?.Labels ?? observed?.labels ?? {};
            const resource = {
              kind: "volume",
              nativeName: store.name,
              labels: actual,
              volumeInstance: actual[VOLUME_INSTANCE_LABEL],
            } as const;
            const ownership = decideDataRootOwnership(resource, {
              dataRoot: plan.identity.dataRoot,
              receipts: deps.options.adoptionReceipts ?? [],
            });
            if (
              observed?.Name === store.name &&
              ownership === "owned" &&
              coherentVolumeOwnership(actual, plan.provider) &&
              Object.entries(volumeOwnershipLabels(plan, store)).every(
                ([key, value]) => key === LANDO_DATA_ROOT_LABEL || actual[key] === value,
              )
            )
              return [];
            return yield* new ProviderUnavailableError({
              providerId: plan.provider,
              operation: "bringUp.volume",
              ...(ownership === "owned"
                ? {
                    message: `Cannot verify ownership of volume ${store.name}.`,
                    remediation: "Export the volume data before recreating the store, then restore the data.",
                  }
                : dataRootRefusal(resource)),
            });
          }
          if (response.status === 201 || response.status === 200)
            return volumeCreationFact({ body: response.body, name: store.name, labels });
          if (response.status === 409) return [];
          return yield* Effect.fail(
            new ProviderUnavailableError({
              providerId: deps.options.ctx.providerId,
              operation: "bringUp.volume",
              message: withApiReason(
                `provider-${deps.options.ctx.providerId} volume create failed with HTTP ${response.status}.`,
                {
                  status: response.status,
                  body: response.body,
                },
                deps.redactor,
              ),
              details: redactDetails(
                { name: store.name, status: response.status, body: response.body },
                deps.redactor,
              ),
              remediation: deps.remediation,
            }),
          );
        }),
      ),
    );
  });

export const isMissingImageCreateResponse = (response: EngineHttpResponse): boolean =>
  response.status === 404 || /no such image/iu.test(response.body);

/**
 * The identity the container is created as. A project-user create always
 * names it explicitly: without one, keep-id runs the container as the mapped
 * id instead of the image's configured user. An image-renumber catalog plan
 * keeps the image user so a root master stays root; a numeric image-renumber
 * plan is a custom image and runs as the host ids that replaced its authored
 * numeric user. Otherwise an authored `user:` wins, and without one the image's
 * own user is read without running anything.
 */
const resolvedCreateUser = (
  deps: BringUpDeps,
  user: CreateUser,
  imageUser: string | undefined,
): Effect.Effect<string | undefined, ProviderError> => {
  switch (user.source) {
    case "plan":
      return Effect.succeed(user.user);
    case "image":
      if (!user.readAtStart) return Effect.succeed(undefined);
      if (imageUser === undefined) return Effect.succeed("root");
      return validateDockerfileUser(
        imageUser === "" ? "root" : imageUser,
        "service image user",
        deps.options.ctx.providerId,
        "bringUp.create",
      );
    default:
      return user satisfies never;
  }
};

const readsImageUser = (service: ServicePlan): boolean => {
  const user = createUser(service);
  return user.source === "image" && user.readAtStart;
};

const inheritsImageEntrypoint = (service: ServicePlan): boolean =>
  Result.match(serviceProcessIntent(service, "prepared"), {
    onFailure: () => false,
    onSuccess: ({ entrypoint }) => entrypoint.source === "supervised" && entrypoint.wraps.source === "image",
  });

/** Image facts the create request needs, read once per attempt. */
interface PreparedCreateImage {
  readonly config: ImageConfig | undefined;
}

interface PreparedServiceImage extends PreparedCreateImage {
  /** The image's VOLUME paths; empty when nobody would be warned about them. */
  readonly volumes: ReadonlyArray<string>;
}

const readImageConfig = (
  deps: BringUpDeps,
  service: ServicePlan,
): Effect.Effect<ImageConfig | undefined, ProviderError> =>
  service.artifact?.kind !== "ref" || deps.api.request === undefined
    ? Effect.succeed(undefined)
    : inspectImageConfig({
        baseRef: service.artifact.ref,
        providerId: deps.options.ctx.providerId,
        request: deps.api.request,
        operation: "bringUp.create",
        subject: "service image",
      });

const createImageConfig = (
  deps: BringUpDeps,
  service: ServicePlan,
): Effect.Effect<ImageConfig | undefined, ProviderError> =>
  readsImageUser(service) || inheritsImageEntrypoint(service) || imagePathVariables(service).length > 0
    ? readImageConfig(deps, service)
    : Effect.succeed(undefined);

const prepareCreateImage = (
  deps: BringUpDeps,
  service: ServicePlan,
): Effect.Effect<PreparedCreateImage, ProviderError> =>
  Effect.gen(function* () {
    if (
      service.artifact?.kind === "ref" &&
      deps.options.ensureImage !== undefined &&
      !deps.ensuredImages.has(service.name)
    ) {
      deps.ensuredImages.set(
        service.name,
        yield* deps.options.ensureImage({ service, ref: service.artifact.ref, force: false }),
      );
    }
    return { config: yield* createImageConfig(deps, service) };
  });

const warnsAboutVolumes = (deps: BringUpDeps, plan: AppPlanBase, service: ServicePlan): boolean =>
  deps.options.eventService !== undefined && authorChoosesStorage(plan, service);

/** Adds the VOLUME paths, reading the image only when the create did not have to. Never fails a create. */
const withImageVolumes = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  plan: AppPlanBase,
  service: ServicePlan,
  image: PreparedCreateImage,
): Effect.fn.Return<PreparedServiceImage> {
  if (!warnsAboutVolumes(deps, plan, service) || !authorMapsImageVolumes(plan, service))
    return { ...image, volumes: [] };
  const config = image.config ?? Option.getOrUndefined(yield* Effect.option(readImageConfig(deps, service)));
  return { ...image, volumes: config?.volumes ?? [] };
});

/**
 * Fails when the reference no longer names the image whose server version the engine checked against
 * the data, for example after another terminal pulled a newer tag. The reference stays in the create
 * request, so this runs before the old container is removed.
 */
const requireCheckedImage = (
  deps: BringUpDeps,
  service: ServicePlan,
): Effect.Effect<void, ServiceStartError> => {
  const checked = service.dataVersion?.series?.imageId;
  const current = deps.ensuredImages.get(service.name);
  if (
    checked === undefined ||
    current === undefined ||
    service.artifact?.kind !== "ref" ||
    sameImageId(checked, current)
  )
    return Effect.void;
  return Effect.fail(
    podmanFailure(deps, {
      service,
      operation: "bringUp.create",
      message: `${service.artifact.ref} changed while Lando was starting ${service.name}, after its version was checked against the existing data.`,
      details: { reference: service.artifact.ref, checked, current },
      remediation: "Run the same command again. Lando checks the new image before it starts the service.",
    }),
  );
};

const prepareServiceImage = (
  deps: BringUpDeps,
  plan: AppPlanBase,
  service: ServicePlan,
): Effect.Effect<PreparedServiceImage, ProviderError> =>
  prepareCreateImage(deps, service).pipe(
    Effect.tap(() => requireCheckedImage(deps, service)),
    Effect.flatMap((image) => withImageVolumes(deps, plan, service, image)),
  );

/** Publishes each warning once per service and path. An advisory never stops the apply. */
const warnAboutVolumes = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  plan: AppPlanBase,
  service: ServicePlan,
  warnings: ReadonlyArray<VolumeWarning>,
) {
  if (!warnsAboutVolumes(deps, plan, service)) return;
  for (const warning of warnings) {
    const key = JSON.stringify([service.name, warning.context.target]);
    if (deps.warnedVolumes.has(key)) continue;
    deps.warnedVolumes.add(key);
    yield* publish(deps, commandWarningEvent(warning, yield* DateTime.now)).pipe(Effect.ignore);
  }
});

const buildCreateRequest = Effect.fn("RuntimeProvider.buildCreateRequest")(function* (
  deps: BringUpDeps,
  plan: AppPlanBase,
  service: ServicePlan,
  name: string,
  endpoints: ReadonlyArray<EndpointPlan>,
  prepared: PreparedCreateImage,
) {
  const lowering = lowerServiceCreate(plan, service, deps.options.dialect ?? libpodLifecycleDialect, {
    stage: "prepared",
    endpoints,
  });
  if (Result.isFailure(lowering)) return yield* loweringStartFailure(deps, service, lowering.failure);
  const lowered = lowering.success;
  const image = prepared.config;
  const createUser = yield* resolvedCreateUser(deps, lowered.user, image?.user);
  const built = yield* Effect.try({
    try: () =>
      buildServiceCreateRequest(plan, service, lowered, {
        name,
        environment: withPathEntries(
          service,
          deps.creationEnvironments.get(service.name) ?? literalServiceEnvironment(service),
          image?.environment,
        ),
        ...(createUser === undefined ? {} : { createUser }),
        ...(image?.entrypoint === undefined ? {} : { imageEntrypoint: image.entrypoint }),
        onMissingArtifact: (artifact) => {
          throw podmanFailure(deps, {
            service,
            operation: "bringUp.artifact",
            message: `provider-${deps.options.ctx.providerId} bringUp requires pre-built artifact references.`,
            details: { artifact },
          });
        },
      }),
    catch: (cause) =>
      cause instanceof ServiceStartError
        ? cause
        : podmanFailure(deps, {
            service,
            operation: "bringUp.create",
            message: `Failed to build provider-${deps.options.ctx.providerId} container create payload.`,
            cause,
          }),
  });
  if (Result.isFailure(built)) return yield* loweringStartFailure(deps, service, built.failure);
  return built.success;
});

/** True when another service waits on a non-started gate of `service` (healthy/completed). */
const serviceNeedsStartIdentity = (plan: AppPlanBase, service: ServicePlan): boolean =>
  Object.values(plan.services).some((dependent) =>
    dependent.dependsOn.some((edge) => edge.condition !== "service_started" && edge.service === service.name),
  );

/** Native id from a successful create body (201/200). Create responses carry Id only, not labels. */
const parseCreateResponseId = (body: string): string | undefined => {
  if (body.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    for (const key of ["Id", "ID", "id"] as const) {
      const value = Reflect.get(parsed, key);
      if (typeof value === "string" && value.length > 0) return value;
    }
    return undefined;
  } catch {
    return undefined;
  }
};

/**
 * Proof of the container create produced or adopted. 201 keeps the response Id;
 * 409 requires an ownership read of the planned name before adoption.
 */
const identityFromCreateResponse = (
  deps: BringUpDeps,
  plan: AppPlanBase,
  service: ServicePlan,
  name: string,
  response: EngineHttpResponse,
): Effect.Effect<string | undefined, ProviderError> => {
  if (response.status === 201 || response.status === 200) {
    return Effect.succeed(parseCreateResponseId(response.body));
  }
  if (response.status !== 409) return Effect.succeed(undefined);
  return inspectOwnedNativeId(
    deps.api,
    {
      kind: "container",
      name,
      labels: containerOwnershipLabels(plan, service.name),
      receipts: deps.options.adoptionReceipts ?? [],
    },
    deps.options.ctx,
  ).pipe(
    Effect.flatMap((id) =>
      id === undefined
        ? Effect.fail(
            podmanFailure(deps, {
              service,
              operation: "bringUp.create",
              message: `provider-${deps.options.ctx.providerId} container create conflicted but no owned container named ${name} was found.`,
              details: { status: response.status, body: response.body },
              publishBody: response.body,
            }),
          )
        : Effect.succeed(id),
    ),
    mapFailures((cause) =>
      cause instanceof ServiceStartError
        ? cause
        : podmanFailure(deps, {
            service,
            operation: "bringUp.create",
            message: `provider-${deps.options.ctx.providerId} could not verify ownership after a container create conflict for ${name}.`,
            details: { status: response.status, body: response.body },
            publishBody: response.body,
            cause,
          }),
    ),
  );
};

const seedEnvironmentForStart = (deps: BringUpDeps, service: ServicePlan, identity: string | undefined) => {
  // Never write by the reusable container name when the engine supplied no native id.
  if (!wantsServiceEnvironmentSnapshot(service) || identity === undefined) return Effect.void;
  return seedServiceEnvironment({
    service,
    identity,
    request: (input) => request(deps, input),
    failure: (message) => podmanFailure(deps, { service, operation: "bringUp.environmentSnapshot", message }),
  });
};

interface CreateContainerResult {
  readonly endpoints: ReadonlyArray<EndpointPlan>;
  readonly identity?: string;
  /** The image facts the successful create used, after any forced pull. */
  readonly prepared: PreparedServiceImage;
}

const createContainer = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  plan: AppPlanBase,
  service: ServicePlan,
  name: string,
  endpoints: ReadonlyArray<EndpointPlan>,
  reassign: (exclude: ReadonlySet<number>) => Effect.Effect<ReadonlyArray<EndpointPlan>, ProviderError>,
  prepared?: PreparedServiceImage,
): Effect.fn.Return<CreateContainerResult, BringUpError> {
  yield* prepareCreationEnvironment(deps, plan, service);
  let preparedImage = prepared ?? (yield* prepareServiceImage(deps, plan, service));
  let createRequest = yield* buildCreateRequest(deps, plan, service, name, endpoints, preparedImage);
  const createIdentity = (response: EngineHttpResponse) =>
    identityFromCreateResponse(deps, plan, service, name, response).pipe(
      Effect.tap((identity) =>
        response.status === 409 ? Effect.void : seedEnvironmentForStart(deps, service, identity),
      ),
    );
  yield* warnAboutVolumes(deps, plan, service, createdVolumeWarnings(service, preparedImage.volumes));
  const response = yield* request(deps, { method: "POST", ...createRequest });
  if (response.status === 201 || response.status === 200 || response.status === 409) {
    const identity = yield* createIdentity(response);
    return { endpoints, prepared: preparedImage, ...(identity === undefined ? {} : { identity }) };
  }
  if (
    deps.options.retryCreateOnMissingImage === true &&
    deps.options.ensureImage !== undefined &&
    service.artifact?.kind === "ref" &&
    isMissingImageCreateResponse(response)
  ) {
    // A Lando-built image exists in no registry; the forced pull that repairs Docker's
    // inspect-200/create-404 disagreement would only reach for a tag that was never published.
    if (isProducedArtifact(service)) {
      return yield* Effect.fail(
        producedImageMissing(deps.options.ctx, String(service.name), service.artifact.ref),
      );
    }
    deps.ensuredImages.set(
      service.name,
      yield* deps.options.ensureImage({ service, ref: service.artifact.ref, force: true }),
    );
    yield* requireCheckedImage(deps, service);
    // A forced pull can replace the image configuration.
    preparedImage = yield* withImageVolumes(deps, plan, service, {
      config: yield* createImageConfig(deps, service),
    });
    yield* warnAboutVolumes(deps, plan, service, createdVolumeWarnings(service, preparedImage.volumes));
    const retry = yield* request(deps, {
      method: "POST",
      ...(yield* buildCreateRequest(deps, plan, service, name, endpoints, preparedImage)),
    });
    if (retry.status === 201 || retry.status === 200 || retry.status === 409) {
      const identity = yield* createIdentity(retry);
      return { endpoints, prepared: preparedImage, ...(identity === undefined ? {} : { identity }) };
    }
    if (!isHostPortBindRejection(retry)) {
      return yield* Effect.fail(
        podmanFailure(deps, {
          service,
          operation: "bringUp.create",
          message: `provider-${deps.options.ctx.providerId} container create failed with HTTP ${retry.status}.`,
          publishBody: retry.body,
          details: {
            status: response.status,
            body: response.body,
            retryStatus: retry.status,
            retryBody: retry.body,
          },
        }),
      );
    }
  } else if (!isHostPortBindRejection(response)) {
    return yield* Effect.fail(
      podmanFailure(deps, {
        service,
        operation: "bringUp.create",
        message: `provider-${deps.options.ctx.providerId} container create failed with HTTP ${response.status}.`,
        publishBody: response.body,
        details: { status: response.status, body: response.body },
      }),
    );
  }
  const rebound = yield* reassign(createAssignedHostPorts(endpoints));
  createRequest = yield* buildCreateRequest(deps, plan, service, name, rebound, preparedImage);
  const bindRetry = yield* request(deps, { method: "POST", ...createRequest });
  if (bindRetry.status === 201 || bindRetry.status === 200 || bindRetry.status === 409) {
    const identity = yield* createIdentity(bindRetry);
    return { endpoints: rebound, prepared: preparedImage, ...(identity === undefined ? {} : { identity }) };
  }
  return yield* Effect.fail(
    podmanFailure(deps, {
      service,
      operation: "bringUp.create",
      message: `provider-${deps.options.ctx.providerId} container create failed with HTTP ${bindRetry.status}.`,
      publishBody: bindRetry.body,
      details: {
        status: response.status,
        body: response.body,
        retryStatus: bindRetry.status,
        retryBody: bindRetry.body,
      },
    }),
  );
});

/** Existing Docker containers need an idempotent connect even when create would attach the shared network. */
const attachmentsAfterCreate = (
  deps: BringUpDeps,
  plan: AppPlanBase,
  service: ServicePlan,
  created: boolean,
) => {
  const dialect = deps.options.dialect ?? libpodLifecycleDialect;
  const { createBody, afterCreate } = createNetworks(plan, service, dialect);
  return !created &&
    dialect.sharedNetworkAttachment === "connect-after-create" &&
    plan.networking?.perAppBridge === null
    ? [...createBody, ...afterCreate]
    : afterCreate;
};

const connectNetwork = (
  deps: BringUpDeps,
  service: ServicePlan,
  name: string,
  attachment: ServiceNetworkAttachment,
): Effect.Effect<void, ProviderError> =>
  request(
    deps,
    networkConnectRequest(deps.networkIds.get(attachment.name) ?? attachment.name, name, attachment.aliases),
  ).pipe(
    Effect.flatMap((response) =>
      isNetworkConnected(response)
        ? Effect.void
        : Effect.fail(
            podmanFailure(deps, {
              service,
              operation: "bringUp.network.connect",
              message: `provider-${deps.options.ctx.providerId} network connect failed with HTTP ${response.status}.`,
              details: { status: response.status, body: response.body },
            }),
          ),
    ),
  );

const startContainer = (deps: BringUpDeps, name: string): Effect.Effect<EngineHttpResponse, ProviderError> =>
  request(deps, { method: "POST", path: `/containers/${encodeURIComponent(name)}/start` });

/**
 * Stops the container a replacement is about to remove. A stop the engine rejected is ignored, because
 * the forced removal that follows is the step that has to succeed. A stop without an answer is not:
 * forcing the removal then would kill a container that may still be cleaning up.
 */
const stopForReplacement = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  plan: AppPlanBase,
  service: ServicePlan,
  containerId: string,
  grace: StopGrace,
): Effect.fn.Return<void, ProviderError> {
  const attempt = yield* attemptStop(
    {
      appId: plan.id,
      providerId: ProviderId.make(deps.options.ctx.providerId),
      service: service.name,
      containerId,
    },
    orPlannedStopGrace(grace, service),
    { api: deps.api, ctx: deps.options.ctx },
  );
  if (attempt._tag !== "Stalled") return;
  return yield* Effect.fail(
    podmanFailure(deps, {
      service,
      operation: "bringUp.stop",
      message: attempt.error.message,
      details: attempt.error.details,
      cause: attempt.error,
    }),
  );
});

/** Stops a completion job in interruption cleanup, giving it the grace period it was created with. */
const stopCompletionJob = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  identity: ShutdownIdentity & { readonly containerId: string },
  service: ServicePlan,
) {
  const failure = (message: string, details?: unknown) =>
    new ProviderUnavailableError({
      providerId: identity.providerId,
      operation: "bringUp.completion.stop",
      message: `Could not confirm ${identity.service} stopped after interruption: ${message}`,
      remediation: `Check the runtime and stop service ${identity.service} before retrying.`,
      ...(details === undefined ? {} : { details: redactDetails(details, deps.redactor) }),
    });
  const result = yield* stopContainer(identity, {
    api: deps.api,
    ctx: deps.options.ctx,
    planned: service,
    alwaysEnds: true,
  }).pipe(
    mapFailures((cause) => {
      const observations = retainedShutdownObservations(cause);
      return failure(
        deps.redactor.redactString(cause.message),
        observations.length === 0 ? undefined : { shutdownObservations: observations },
      );
    }),
  );
  const observed = result.shutdownObservations[0];
  if (observed === undefined || observed.status === "exited" || observed.reason === "container-absent")
    return;
  return yield* failure(`shutdown inspection reported ${observed.reason}.`, {
    shutdownObservations: [observed],
  });
});

const removeContainer = (deps: BringUpDeps, service: ServicePlan, name: string) =>
  removeRuntimeContainer(deps.api, name, { ...deps.options.ctx, operation: "bringUp.remove" }).pipe(
    mapFailures((cause) =>
      podmanFailure(deps, {
        service,
        operation: "bringUp.remove",
        message: cause.message,
        details: cause.details,
        cause,
      }),
    ),
  );

const publish = (
  deps: BringUpDeps,
  event: Parameters<EventPublisher["publish"]>[0],
): Effect.Effect<void, ProviderInternalError> =>
  deps.options.eventService === undefined
    ? Effect.void
    : deps.options.eventService.publish(event).pipe(
        mapFailures(
          (cause) =>
            new ProviderInternalError({
              providerId: deps.options.ctx.providerId,
              operation: "bringUp.event",
              message: `Failed to publish lifecycle event: ${event._tag}`,
              remediation: deps.remediation,
              cause,
            }),
        ),
      );

/**
 * Reads the volumes the container about to be removed has, warns about the ones whose files may go
 * with it, and returns the proven anonymous paths no planned mount covers.
 */
const reviewPredecessorVolumes = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  plan: AppPlanBase,
  service: ServicePlan,
  body: unknown,
) {
  const predecessor = yield* predecessorVolumes({
    plan,
    body,
    request: (volumeRequest) => request(deps, volumeRequest),
  });
  yield* warnAboutVolumes(deps, plan, service, replacedVolumeWarnings(plan, service, predecessor));
  const planned = new Set<string>(service.mounts.map((mount) => mount.target));
  return predecessor.anonymous.filter((path) => !planned.has(path));
});

const startService = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  plan: AppPlanBase,
  service: ServicePlan,
  beforeStart: {
    readonly inspected: InspectedContainer | undefined;
    /** Gates and continues dependencies before an actual start; a result means do not start. */
    readonly continueDependencies: Effect.Effect<StartResult | undefined, BringUpError>;
  },
): Effect.fn.Return<StartResult, BringUpError> {
  const name = containerName(plan, service);
  const providerId = ProviderId.make(deps.options.ctx.providerId);
  const needsIdentity = serviceNeedsStartIdentity(plan, service);

  if (deps.options.signal?.aborted === true) {
    yield* Effect.fail(
      podmanFailure(deps, {
        service,
        operation: "bringUp",
        message: `provider-${deps.options.ctx.providerId} bringUp was cancelled before service start.`,
      }),
    );
  }

  const inspected = beforeStart.inspected ?? (yield* inspectContainer(deps, name));
  const existingId = inspected.exists
    ? yield* verifiedNativeId(
        JSON.stringify(inspected.body),
        containerOwnershipLabels(plan, service.name),
        deps.options.ctx,
        {
          kind: "container",
          name,
          receipts: deps.options.adoptionReceipts ?? [],
        },
      )
    : undefined;
  const published = service.endpoints.flatMap((endpoint) =>
    endpoint.kind === "published" ? [endpoint] : [],
  );
  const plannedFingerprint = fingerprintPlannedPublishPorts(published);
  const portMismatch =
    plannedFingerprint.length > 0 &&
    inspected.publishFingerprint.length > 0 &&
    inspected.publishFingerprint !== plannedFingerprint;
  const existedBefore = inspected.exists;
  const change = yield* decideServiceChange(
    serviceChangeReads(deps, plan, () => Effect.succeed(inspected)),
    service,
    inspected,
  );
  const replacing = change.action === "replace";
  if (!inspected.running || replacing) {
    const continuation = yield* Effect.exit(beforeStart.continueDependencies);
    if (Exit.isFailure(continuation)) return { changed: false, continuationCause: continuation.cause };
    if (continuation.value !== undefined) return continuation.value;
  }
  yield* publish(
    deps,
    PreServiceStartEvent.make({
      eventName: "pre-service-start",
      appRef: appRef(plan),
      serviceName: service.name,
      providerId,
      timestamp: yield* DateTime.now,
    }),
  );
  let replacedReason: ServiceContainerChange["reason"];
  let anonymousVolumes: readonly string[] = [];
  let before = inspected;
  let startedIdentity: string | undefined = before.exists ? existingId : undefined;
  let preparedCreateImage: PreparedServiceImage | undefined;
  if (!before.running || replacing) yield* prepareSecretFiles(deps, service);
  if (replacing) {
    yield* prepareCreationEnvironment(deps, plan, service);
    // Keep the predecessor if image inspection fails.
    preparedCreateImage = yield* prepareServiceImage(deps, plan, service);
    if (existingId !== undefined) {
      anonymousVolumes = yield* reviewPredecessorVolumes(deps, plan, service, inspected.body);
      yield* stopForReplacement(deps, plan, service, existingId, stopGraceFromInspect(inspected.body));
      yield* removeContainer(deps, service, existingId);
      replacedReason = change.reason;
    }
    before = ABSENT;
    startedIdentity = undefined;
  }
  const publishHost = classifyServicePublishHost({
    platform: deps.options.platform ?? process.platform,
    ...(deps.options.daemonUrl === undefined ? {} : { daemonUrl: deps.options.daemonUrl }),
  });
  const prepareEndpoints = (exclude?: ReadonlySet<number>) =>
    prepareCreatePublishEndpoints({
      endpoints: service.endpoints,
      ...(inspected.body === undefined ? {} : { inspect: inspected.body }),
      copyInspectHostPort: exclude === undefined && inspected.exists && !before.exists && !portMismatch,
      host: publishHost,
      ...(deps.options.probeBind === undefined ? {} : { probeBind: deps.options.probeBind }),
      ...(exclude === undefined ? {} : { exclude }),
    });
  let changed = false;
  const inspectedBindings = hostConfigOf(inspected.body);
  let createEndpoints =
    before.exists && shouldProbeServicePublishPort(publishHost)
      ? copyInspectHostPorts(service.endpoints, inspectedBindings)
      : service.endpoints;
  if (!before.exists) {
    createEndpoints = yield* prepareEndpoints();
    const created = yield* createContainer(
      deps,
      plan,
      service,
      name,
      createEndpoints,
      prepareEndpoints,
      preparedCreateImage,
    );
    createEndpoints = created.endpoints;
    startedIdentity = created.identity;
    preparedCreateImage = created.prepared;
    changed = true;
  }
  if (needsIdentity && startedIdentity === undefined) {
    return yield* Effect.fail(
      podmanFailure(deps, {
        service,
        operation: "bringUp.create",
        message: `provider-${deps.options.ctx.providerId} could not establish a start identity for ${name}.`,
      }),
    );
  }
  for (const attachment of attachmentsAfterCreate(deps, plan, service, !before.exists)) {
    yield* connectNetwork(deps, service, name, attachment);
  }
  const startsByIdentity = needsIdentity || hasSecretFiles(service);
  const startRef = startsByIdentity && startedIdentity !== undefined ? startedIdentity : name;
  if (!before.running) {
    if (isUnstartedServiceContainer(before.body))
      yield* seedEnvironmentForStart(deps, service, startedIdentity);
    yield* deliverSecretFiles(deps, service, startedIdentity);
    const response = yield* startContainer(deps, startRef);
    if (response.status !== 204 && response.status !== 304) {
      const assigned = createAssignedHostPorts(
        createEndpoints.filter((_endpoint, index) => {
          const desired = service.endpoints[index];
          return desired?.kind === "published" && desired.publication.hostPort === undefined;
        }),
      );
      let retry: EngineHttpResponse | undefined;
      if (isHostPortBindRejection(response) && assigned.size > 0) {
        yield* prepareCreationEnvironment(deps, plan, service);
        // Keep the container this recovery replaces if image inspection fails.
        preparedCreateImage ??= yield* prepareServiceImage(deps, plan, service);
        const recoveryId =
          startedIdentity ??
          (yield* inspectOwnedNativeId(
            deps.api,
            {
              kind: "container",
              name,
              labels: containerOwnershipLabels(plan, service.name),
              receipts: deps.options.adoptionReceipts ?? [],
            },
            deps.options.ctx,
          ));
        if (recoveryId !== undefined) {
          if (existedBefore && replacedReason === undefined) {
            anonymousVolumes = yield* reviewPredecessorVolumes(deps, plan, service, inspected.body);
          }
          // A container this bring-up created carries the planned grace, not the predecessor's.
          yield* stopForReplacement(
            deps,
            plan,
            service,
            recoveryId,
            stopGraceFromInspect(before.exists ? inspected.body : undefined),
          );
          yield* removeContainer(deps, service, recoveryId);
          // Preserve the original replacement reason if bind recovery recreates it again.
          if (existedBefore) replacedReason ??= "host-port";
        }
        createEndpoints = yield* prepareEndpoints(assigned);
        const recovered = yield* createContainer(
          deps,
          plan,
          service,
          name,
          createEndpoints,
          prepareEndpoints,
          preparedCreateImage,
        );
        createEndpoints = recovered.endpoints;
        // Bind recovery swaps the proof to the replacement container.
        startedIdentity = recovered.identity;
        if (needsIdentity && startedIdentity === undefined) {
          return yield* Effect.fail(
            podmanFailure(deps, {
              service,
              operation: "bringUp.create",
              message: `provider-${deps.options.ctx.providerId} bind recovery could not establish a start identity for ${name}.`,
            }),
          );
        }
        for (const attachment of attachmentsAfterCreate(deps, plan, service, true)) {
          yield* connectNetwork(deps, service, name, attachment);
        }
        yield* deliverSecretFiles(deps, service, startedIdentity);
        const recoveryRef = startsByIdentity && startedIdentity !== undefined ? startedIdentity : name;
        retry = yield* startContainer(deps, recoveryRef);
      }
      if (retry === undefined || (retry.status !== 204 && retry.status !== 304)) {
        return yield* Effect.fail(
          podmanFailure(deps, {
            service,
            operation: "bringUp.start",
            message: `provider-${deps.options.ctx.providerId} container start failed with HTTP ${retry?.status ?? response.status}.`,
            publishBody: (retry ?? response).body,
            details: {
              status: response.status,
              body: response.body,
              ...(retry === undefined ? {} : { retryStatus: retry.status, retryBody: retry.body }),
            },
          }),
        );
      }
    }
    changed = true;
  }

  // Post-start inspect is always by planned name; gated proof must still match.
  const after = yield* inspectContainer(deps, name);
  if (needsIdentity) {
    const afterId = after.exists ? yield* verifiedStartId(deps, plan, service, after.body) : undefined;
    if (afterId === undefined || afterId !== startedIdentity) {
      return {
        changed,
        dependencyUnavailable: {
          reason: !after.exists ? "missing" : afterId === undefined ? "unverified" : "replaced",
        },
      };
    }
  }
  const observed = startObservation(after.body);
  const completionIntent = completionIntentServices(deps.options.completionPlan ?? plan).has(
    String(service.name),
  );
  const completed = completionIntent && observed.status === "exited" && observed.exitCode === 0;
  const supervised =
    !completionIntent &&
    (observed.status === "restarting" || observed.status === "exited" || observed.status === "dead") &&
    restartVerdict({
      source: "planned",
      service,
      state: observed.status,
      exitCode: "exitCode" in observed ? observed.exitCode : undefined,
    }) === "expected";
  if ((!after.running || observed.status === "restarting") && !completed && !supervised) {
    // Gated services return evidence so a scheduled completion gate can project the
    // same diagnostic without a redundant wait. Direct starts keep the Effect failure.
    if (needsIdentity) {
      const action =
        replacedReason !== undefined
          ? "replaced"
          : !existedBefore
            ? "created"
            : before.running
              ? "kept"
              : "started";
      deps.changes.set(String(service.name), {
        action,
        ...(replacedReason === undefined ? {} : { reason: replacedReason }),
        ...(anonymousVolumes.length === 0 ? {} : { anonymousVolumes }),
      });
      return {
        changed,
        ...(startedIdentity === undefined ? {} : { startedIdentity }),
        startFailure: startFailureOf(observed),
      };
    }
    const failure = startFailureOf(observed);
    const exitedId =
      failure.status === "not-running"
        ? undefined
        : (startedIdentity ?? (yield* verifiedStartId(deps, plan, service, after.body)));
    const exit = exitedId === undefined ? undefined : startFailureExit(failure, exitedId);
    if (exit !== undefined) deps.startExits.set(String(service.name), exit);
    return yield* Effect.fail(
      podmanFailure(deps, {
        service,
        operation: "bringUp.start",
        message: `provider-${deps.options.ctx.providerId} container did not reach running state.`,
        details: { startFailure: failure },
      }),
    );
  }

  const action =
    replacedReason !== undefined
      ? "replaced"
      : !existedBefore
        ? "created"
        : before.running
          ? "kept"
          : "started";
  deps.changes.set(String(service.name), {
    action,
    ...(replacedReason === undefined ? {} : { reason: replacedReason }),
    ...(anonymousVolumes.length === 0 ? {} : { anonymousVolumes }),
  });

  yield* publish(
    deps,
    PostServiceStartEvent.make({
      eventName: "post-service-start",
      appRef: appRef(plan),
      serviceName: service.name,
      providerId,
      timestamp: yield* DateTime.now,
    }),
  );

  return {
    changed,
    ...(needsIdentity && startedIdentity !== undefined
      ? {
          startedIdentity,
          startedIncarnation: observationIncarnation(startedIdentity, observed),
        }
      : {}),
  };
});

const verifiedStartId = (deps: BringUpDeps, plan: AppPlanBase, service: ServicePlan, body: unknown) =>
  verifiedNativeId(JSON.stringify(body), containerOwnershipLabels(plan, service.name), deps.options.ctx).pipe(
    Effect.catchTag("ProviderUnavailableError", () => Effect.succeed(undefined)),
  );

type RestartProgress = Pick<IncarnationSnapshot, "restartCount" | "startedAtMillis">;

const mergeRestartProgress = (
  progress: RestartProgress | undefined,
  next: IncarnationSnapshot,
): RestartProgress => {
  const restartCount = next.restartCount ?? progress?.restartCount;
  const startedAtMillis = next.startedAtMillis ?? progress?.startedAtMillis;
  return {
    ...(restartCount === undefined ? {} : { restartCount }),
    ...(startedAtMillis === undefined ? {} : { startedAtMillis }),
  };
};

const progressChanged = (progress: RestartProgress | undefined, next: IncarnationSnapshot): boolean =>
  progress === undefined ||
  (next.restartCount !== undefined && next.restartCount !== progress.restartCount) ||
  (next.startedAtMillis !== undefined && next.startedAtMillis !== progress.startedAtMillis);

const dependencyExitDetails = (service: string, gate: string, exit: DependencyExit) => {
  const restart = exit.restartCount === undefined ? {} : { restartCount: exit.restartCount };
  const previous = exit.previousExitCode === undefined ? {} : { previousExitCode: exit.previousExitCode };
  return {
    dependencyExit:
      exit.status === "dead"
        ? { service, gate, status: exit.status, ...restart, ...previous }
        : {
            service,
            gate,
            status: exit.status,
            ...restart,
            ...(exit.exitCode === undefined ? {} : { exitCode: exit.exitCode }),
            ...previous,
          },
  };
};

const dependencyExitMessage = (dependency: string, exit: DependencyExit): string => {
  const description =
    exit.status === "dead"
      ? "is dead"
      : `exited${exit.exitCode === undefined ? "" : ` with code ${exit.exitCode}`}`;
  const history =
    exit.restartCount !== undefined && exit.restartCount > 0
      ? ` after ${exit.restartCount} restart${exit.restartCount === 1 ? "" : "s"}`
      : "";
  const previous =
    exit.previousExitCode === undefined ? "" : ` Its previous exit code was ${exit.previousExitCode}.`;
  return `Dependency ${dependency} ${description}${history}.${previous} `;
};

const inspectStartedContainer = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  target: { readonly plan: AppPlanBase; readonly service: ServicePlan; readonly nativeId: string },
) {
  const { plan, service, nativeId } = target;
  const inspected = yield* inspectContainer(deps, containerName(plan, service));
  if (!inspected.exists) return { _tag: "Unavailable" as const, reason: "missing" as const };
  const observedId = yield* verifiedStartId(deps, plan, service, inspected.body);
  if (observedId === undefined) return { _tag: "Unavailable" as const, reason: "unverified" as const };
  if (observedId !== nativeId) return { _tag: "Unavailable" as const, reason: "replaced" as const };
  return { _tag: "Observed" as const, state: startObservation(inspected.body) };
});

const sanitizeDependencyInspect = <A, E extends ProviderError>(
  deps: BringUpDeps,
  inspect: Effect.Effect<A, E>,
) =>
  interruptOnAbort(
    inspect.pipe(
      Effect.catchCause((cause) =>
        Effect.failCause(mapDefectCause(cause, () => "Dependency inspect defect.")),
      ),
      mapFailures((error) => redactProviderError(error, deps.redactor, { cause: "omit" })),
    ),
    deps.options.signal,
  );

/** A sample taken while the gate still retries: a slow inspect is inconclusive, never fatal. */
const inspectDependency = (
  deps: BringUpDeps,
  target: { readonly plan: AppPlanBase; readonly service: ServicePlan; readonly nativeId: string },
) =>
  sanitizeDependencyInspect(
    deps,
    withDeadline(inspectStartedContainer(deps, target), Duration.seconds(1)).pipe(
      Effect.map((checked) => (checked._tag === "Completed" ? checked.value : { _tag: "TimedOut" as const })),
    ),
  );

const observationIncarnation = (
  containerId: string,
  state: ReturnType<typeof startObservation>,
): IncarnationSnapshot => ({
  containerId,
  ...("restartCount" in state && state.restartCount !== undefined
    ? { restartCount: state.restartCount }
    : {}),
  ...("since" in state && typeof state.since === "string"
    ? (() => {
        const millis = startedAtIsoMillis(state.since);
        return millis === undefined ? {} : { startedAtMillis: millis };
      })()
    : {}),
});

const dependencyExitFromState = (
  state: ReturnType<typeof startObservation>,
  containerId: string,
): DependencyExit | undefined => {
  if (state.status !== "exited" && state.status !== "dead") return undefined;
  const incarnation = {
    containerId,
    ...(state.since === undefined ? {} : { since: state.since }),
    ...("restartCount" in state && state.restartCount !== undefined
      ? { restartCount: state.restartCount }
      : {}),
  };
  return state.status === "dead"
    ? { status: "dead", ...incarnation }
    : {
        status: "exited",
        ...incarnation,
        ...(state.exitCode === undefined ? {} : { exitCode: state.exitCode }),
      };
};

const terminalDependency = (
  state: ReturnType<typeof startObservation>,
  containerId: string,
): DependencyExit | undefined => {
  if (state.status !== "exited" && state.status !== "dead") return undefined;
  if (
    restartVerdict({
      source: "observed",
      state: state.status,
      policy: state.policy,
      exitCode: state.exitCode,
    }) !== "not-expected"
  )
    return undefined;
  return dependencyExitFromState(state, containerId);
};

const DEPENDENCY_RESTART_INSPECTION_INTERVAL_MS = 250;
const DEPENDENCY_RESTART_QUIET_MS = 5_000;

const SERVICE_START_LOG_TAIL_TIMEOUT = Duration.seconds(4);

const captureServiceLogTail = Effect.fnUntraced(
  function* (
    deps: BringUpDeps,
    plan: AppPlanBase,
    service: ServicePlan,
    extras?: {
      readonly exit?: DependencyExit;
      readonly exitCode?: number;
      readonly timedOut?: boolean;
    },
  ): Effect.fn.Return<
    | {
        readonly logTail: ServiceStartLogTail;
        readonly dataVersion?: NonNullable<ReturnType<typeof classifyDataVersionRefusal>>;
        readonly findings: StartLogFindings;
      }
    | undefined,
    ProviderError
  > {
    const exit = extras?.exit;
    const since = exit?.since;
    const startedAt = since === undefined ? undefined : DateTime.toEpochMillis(DateTime.makeUnsafe(since));
    const startedAtMillis = startedAtIsoMillis(since);
    const contract = service.dataVersion;
    const tail = startupFailureLogLookback(since === undefined ? "newest" : "incarnation");
    const container = exit?.containerId ?? containerName(plan, service);
    const { ctx } = deps.options;
    const { wholeToken, publicValues } = planRedactionValues(plan);
    // A container kept from an earlier start can hold secrets this start never resolved. When they
    // cannot be read the capture fails, which omits the tail.
    const held = yield* readOneContainerSecrets(deps.api, ctx, container);
    const own =
      held === undefined
        ? undefined
        : containerRedaction(held, plannedSecrets([service]), new Set([...wholeToken, ...publicValues]));
    const collected = yield* Stream.runCollect(
      containerConsoleLogs(deps.api, ctx, container, service.name, {
        follow: false,
        tail,
        sources: [],
        ...(startedAt === undefined ? {} : { since: incarnationLogSince(startedAt) }),
      }),
    );
    const provided = yield* Effect.serviceOption(StartFailureLogRedactor);
    const tokens = {
      authoritativeTokens: own?.substring ?? [],
      wholeTokenValues: [...wholeToken, ...(own?.wholeToken ?? [])],
    };
    const redactor = Option.isSome(provided)
      ? yield* provided.value(tokens)
      : ctx.redactorFor === undefined
        ? standaloneSecretsRedactor(ctx.env, tokens)
        : yield* ctx.redactorFor(tokens);
    // With `since`, display the same incarnation-filtered lines classification reads.
    const shown =
      startedAt === undefined
        ? collected.flatMap((chunk) => chunk.line.split("\n"))
        : startupFailureLogLines(collected, startedAt, tail);
    if (shown.length === 0) return undefined;
    const dataVersion =
      contract !== undefined && since !== undefined
        ? classifyDataVersionRefusal(contract, { exitCode: extras?.exitCode, lines: shown })
        : undefined;
    const current =
      dataVersion === undefined || exit === undefined
        ? undefined
        : yield* inspectStartedContainer(deps, { plan, service, nativeId: exit.containerId }).pipe(
            Effect.catch(() => Effect.succeed(undefined)),
          );
    const exitIncarnation: IncarnationSnapshot | undefined =
      exit === undefined
        ? undefined
        : {
            containerId: exit.containerId,
            ...(exit.restartCount === undefined ? {} : { restartCount: exit.restartCount }),
            ...(startedAtMillis === undefined ? {} : { startedAtMillis }),
          };
    const sameIncarnation =
      current?._tag === "Observed" &&
      exit !== undefined &&
      exitIncarnation !== undefined &&
      confirmSameIncarnation(exitIncarnation, observationIncarnation(exit.containerId, current.state)) &&
      current.state.status === exit.status &&
      current.state.exitCode === exit.exitCode;
    const { lines, truncated } = redactedLogTail(shown, redactor, SERVICE_LOG_TAIL_REPORT);
    return {
      logTail: {
        service: String(service.name),
        lines,
        truncated,
        ...(extras?.exitCode === undefined ? {} : { exitCode: extras.exitCode }),
        ...(extras?.timedOut === true ? { timedOut: true } : {}),
      },
      ...(dataVersion === undefined || !sameIncarnation ? {} : { dataVersion }),
      findings: startLogFindings(service, extras?.exitCode, shown),
    };
  },
  (effect) =>
    withDeadline(effect, SERVICE_START_LOG_TAIL_TIMEOUT).pipe(
      Effect.map((result) => (result._tag === "Completed" ? result.value : undefined)),
    ),
  Effect.catchCause((cause) =>
    cause.reasons.length === 1 &&
    cause.reasons[0]?._tag === "Fail" &&
    Context.getOrUndefined(Cause.reasonAnnotations(cause.reasons[0]), FailureRoleAnnotation) === undefined
      ? Effect.succeed(undefined)
      : Effect.failCause(mapDefectCause(cause, () => "Start log capture defect.")),
  ),
  (effect, deps) =>
    effect.pipe(mapFailures((error) => redactProviderError(error, deps.redactor, { cause: "omit" }))),
);

export const withServiceStartLogs = (
  error: ServiceStartError,
  captured: Effect.Success<ReturnType<typeof captureServiceLogTail>>,
): ServiceStartError => {
  if (captured === undefined) return error;
  const { logTail, findings } = captured;
  const startFailure = startFailureEvidence(error);
  const dataVersion = captured.dataVersion?.finding ?? error.dataVersion;
  const hint = captured.dataVersion?.hint;
  const details =
    startFailure === undefined
      ? error.details
      : {
          startFailure: {
            ...startFailure,
            ...findings,
            ...(hint === undefined ? {} : { dataVersionHint: hint }),
          },
        };
  return new ServiceStartError({
    providerId: error.providerId,
    operation: error.operation,
    message: error.message,
    service: error.service,
    ...(details === undefined ? {} : { details }),
    remediation: error.remediation,
    ...(error.cause === undefined ? {} : { cause: error.cause }),
    logTail,
    ...(error.listener === undefined ? {} : { listener: error.listener }),
    ...(dataVersion === undefined ? {} : { dataVersion }),
    ...(error.publishRefusal === undefined ? {} : { publishRefusal: error.publishRefusal }),
  });
};

const captureStartFailure = (
  deps: BringUpDeps,
  plan: AppPlanBase,
  error: BringUpError,
): Effect.Effect<never, BringUpError> => {
  const aborted = deps.options.signal?.aborted === true;
  const named =
    !aborted && error instanceof ServiceStartError
      ? plan.services[ServiceName.make(error.service)]
      : undefined;
  const exit = named === undefined ? undefined : deps.startExits.get(String(named.name));
  const capture =
    named === undefined
      ? Effect.succeed(undefined)
      : captureServiceLogTail(
          deps,
          plan,
          named,
          exit === undefined
            ? undefined
            : { exit, ...(exit.exitCode === undefined ? {} : { exitCode: exit.exitCode }) },
        );
  return capture.pipe(
    Effect.catchCause((cause) => Effect.failCause(mergeFailure(Cause.fail(error), cause, "cleanup"))),
    Effect.flatMap((captured) =>
      deps.options.signal?.aborted === true
        ? Effect.interrupt
        : Effect.fail(error instanceof ServiceStartError ? withServiceStartLogs(error, captured) : error),
    ),
  );
};

const bringUpDeps = (api: EngineHttpApi, options: BringUpOptions, plan: AppPlanBase): BringUpDeps => ({
  api,
  options,
  remediation: applyRemediationFor(plan),
  creationEnvironments: new Map(),
  secretFiles: new Map(),
  secretFileChanges: new Map(),
  changes: new Map(),
  networkIds: new Map(),
  startExits: new Map(),
  redactor: redactorFor(options.ctx),
  ensuredImages: new Map(),
  warnedVolumes: new Set(),
});

/** The containers this apply removes, and an inspect that counts one holding a planned name as gone. */
const readPlannedContainers = Effect.fnUntraced(function* (
  deps: BringUpDeps,
  api: EngineHttpApi,
  plan: AppPlanBase,
) {
  const { ctx, adoptionReceipts } = deps.options;
  const containers = yield* listLabeledServiceContainers(api, ctx, plan.id);
  const stales = selectStaleServiceContainers(plan, ctx.providerId, containers, adoptionReceipts);
  const staleIds = new Set(stales.map(({ containerId }) => containerId));
  const inspectPlanned = Effect.fnUntraced(function* (service: ServicePlan) {
    const inspected = yield* inspectContainer(deps, containerName(plan, service));
    return staleIds.has(containerIdOf(inspected.body) ?? "") ? ABSENT : inspected;
  });
  return { stales, inspectPlanned };
});

/**
 * Whether something else took a host port Lando chose for a container that is stopped. Its start would
 * then fail to bind, and `bringUp` recovers by replacing the container.
 */
const assignedHostPortTaken = Effect.fnUntraced(function* (
  { options }: BringUpDeps,
  service: ServicePlan,
  inspected: InspectedContainer,
) {
  const host = classifyServicePublishHost({
    platform: options.platform ?? process.platform,
    ...(options.daemonUrl === undefined ? {} : { daemonUrl: options.daemonUrl }),
  });
  // While the container runs, it holds its ports itself.
  if (inspected.running || !shouldProbeServicePublishPort(host)) return false;
  const probe = options.probeBind ?? probeServicePublishBind;
  for (const [index, endpoint] of copyInspectHostPorts(
    service.endpoints,
    hostConfigOf(inspected.body),
  ).entries()) {
    const planned = service.endpoints[index];
    if (planned?.kind !== "published" || planned.publication.hostPort !== undefined) continue;
    if (endpoint.kind !== "published" || endpoint.publication.hostPort === undefined) continue;
    const { bindAddress, hostPort } = endpoint.publication;
    if (
      (yield* probe(bindAddress ?? "127.0.0.1", hostPort, publishTransport(endpoint))).kind === "EADDRINUSE"
    )
      return true;
  }
  return false;
});

/**
 * The plans that a container made from the record could come from. A record leaves out the mounts an
 * integration such as agent forwarding adds, so the second plan takes them from the planned service.
 */
const recordedCreations = (applied: AppPlanBase, planned: ServicePlan): ReadonlyArray<AppPlanBase> => {
  const recorded = applied.services[planned.name];
  if (recorded === undefined) return [];
  const added = planned.mounts.filter(
    ({ origin, target }) =>
      origin === "integration" &&
      !isSessionMountTarget(target) &&
      !recorded.mounts.some((mount) => mount.target === target),
  );
  const mounts = orderMounts([...recorded.mounts, ...added]);
  return [
    applied,
    ...(added.length === 0
      ? []
      : [{ ...applied, services: { ...applied.services, [planned.name]: { ...recorded, mounts } } }]),
  ];
};

const labelled = (plan: AppPlanBase, name: ServiceName) => {
  const service = plan.services[name];
  return service === undefined
    ? undefined
    : Result.match(commonContainerLabels(plan, service), {
        onFailure: () => undefined,
        onSuccess: (labels) => ({ plan, service, labels }),
      });
};

/**
 * What `bringUp` would do to each service's container, by the decision it makes itself. Private file
 * mounts are judged by content, so nothing is staged, and a read that fails leaves its fact open.
 * `applied` and `sanitize` give the record of the last apply and a plan in the form it is recorded in.
 */
export const previewBringUp = Effect.fn("RuntimeProvider.previewBringUp")(function* (
  logicalPlan: AppPlanBase,
  options: Omit<BringUpOptions, "resolveContainerHelper" | "resolveSecretFiles"> & {
    readonly locateContainerHelper?: BringUpOptions["resolveContainerHelper"];
    readonly applied?: AppPlanBase;
    readonly sanitize?: ((plan: AppPlanBase) => AppPlanBase) | undefined;
  },
  preview: Omit<PreviewApplyOptions, "reconcile">,
): Effect.fn.Return<Readonly<Record<string, ServiceChangePreview>>, BringUpError> {
  const { api } = options;
  if (api?.request === undefined) return yield* missingApi(options.ctx, "previewApply");
  const { sanitize = (recorded) => recorded } = options;
  // The record keeps route values as expressions, but the container was created with their text.
  const applied = options.applied && withRecordedRouteUrls(options.applied, options.applied);
  const withLastRouteUrls = (unsettled: AppPlanBase) =>
    applied === undefined ? unsettled : withRecordedRouteUrls(unsettled, applied);
  const withHelperMounts = (unmounted: AppPlanBase) =>
    prepareContainerHelperMounts(unmounted, {
      ...options,
      resolveContainerHelper: options.locateContainerHelper,
    });
  const plan = yield* withHelperMounts(logicalPlan);
  const deps = bringUpDeps(api, options, plan);
  const { inspectPlanned } = yield* readPlannedContainers(deps, api, plan);
  const { afterStop = false, open = {}, resolveSecretFiles } = preview;
  const unread = new Set<ServiceName>();
  const uncompared = new Set<ServiceName>();
  const openFacts = (service: ServicePlan) => [
    ...(open[service.name] ?? []),
    ...(unread.has(service.name) ? (["private-file-copies"] as const) : []),
    ...(uncompared.has(service.name) ? (["other-settings"] as const) : []),
  ];
  const reads = serviceChangeReads(deps, plan, inspectPlanned);
  const desired = withLastRouteUrls(sanitize(logicalPlan));
  const recordedChanges = (name: ServiceName): ReadonlyArray<string> => {
    const before = applied?.services[name];
    const after = desired.services[name];
    return applied === undefined || before === undefined || after === undefined
      ? []
      : changedCreateSettings({ plan: applied, service: before }, { plan: desired, service: after });
  };
  const decided = yield* decideServiceChanges<BringUpError>({
    ...reads,
    afterStop,
    openFacts,
    inspect: Effect.fnUntraced(function* (service) {
      const inspected = yield* inspectPlanned(service);
      if (inspected.exists)
        yield* verifiedNativeId(
          JSON.stringify(inspected.body),
          containerOwnershipLabels(plan, service.name),
          options.ctx,
          {
            kind: "container",
            name: containerName(plan, service),
            receipts: options.adoptionReceipts ?? [],
          },
        );
      return inspected;
    }),
    recreateReasons: Effect.fnUntraced(function* (service, inspected) {
      const facts = new Set(openFacts(service));
      const reasons = bringUpRecreateReasons(plan, service, inspected, facts);
      const desired = labelled(plan, service.name);
      if (Result.isFailure(reasons) || desired === undefined) {
        unread.add(service.name);
        return [];
      }
      if (reasons.success.length > 0 || !fingerprintIsOpen(desired.labels, inspected, facts))
        return reasons.success;
      // The open fact hides every other setting too. Only the record of this very container shows them.
      const creations = yield* Effect.forEach(
        applied === undefined
          ? []
          : recordedCreations(applied, logicalPlan.services[service.name] ?? service),
        withHelperMounts,
      );
      const created = inspected.labels?.[CREATE_CONFIG_LABEL];
      const origin = creations
        .map((creation) => labelled(creation, service.name))
        .find((creation) => created !== undefined && creation?.labels[CREATE_CONFIG_LABEL] === created);
      if (origin === undefined) {
        uncompared.add(service.name);
        return [];
      }
      // A route value that reads differently even with the last URLs is no proof: its route can change too.
      const last = withLastRouteUrls(plan).services[service.name]?.environment ?? {};
      const rereads = Object.entries(service.environment).some(
        ([key, value]) => isRouteText(value) && last[key] !== origin.service.environment[key],
      );
      if (createConfigDiffers(origin, desired, facts))
        return [
          createConfigDrift(
            plan,
            service,
            inspected,
            (candidate) => !rereads && !createConfigDiffers(origin, candidate, facts),
          ),
        ];
      if (rereads) uncompared.add(service.name);
      return [];
    }),
    secretFilesChanged: Effect.fnUntraced(function* (service, inspected) {
      if (!hasSecretFiles(service)) return false;
      const files = yield* resolveSecretFiles?.(service) ?? Effect.succeed(undefined);
      if (files === undefined) return undefined;
      deps.secretFiles.set(service.name, files);
      // Only the provider's inspection is best effort. A resolver refusal must abort preview.
      return yield* secretFilesChanged(deps, service, inspected).pipe(Effect.orElseSucceed(() => undefined));
    }),
    openStartFacts: (service, inspected) =>
      Effect.map(assignedHostPortTaken(deps, service, inspected), (taken) =>
        taken ? (["host-port"] as const) : [],
      ),
  });
  return Object.fromEntries(
    [...decided].map(([name, { inspected: _inspected, ...decision }]) => {
      const { change } = decision;
      const settings = change.action === "replace" && change.reason === "config" ? recordedChanges(name) : [];
      return [name, { ...decision, ...(settings.length === 0 ? {} : { changedSettings: settings }) }];
    }),
  );
});

export const bringUp = Effect.fn("RuntimeProvider.bringUp")(function* (
  logicalPlan: AppPlanBase,
  options: BringUpOptions,
): Effect.fn.Return<ApplyResult, BringUpError> {
  const barrier = yield* seedBarrierFor(logicalPlan, options.ctx.providerId);
  yield* validateHealthcheckExecution(logicalPlan, options.executeReadinessAttempt);
  yield* validateServiceCreates(logicalPlan, options.dialect ?? libpodLifecycleDialect);
  const api = options.api;
  if (api?.request === undefined) {
    return yield* Effect.fail(missingApi(options.ctx, "bringUp"));
  }
  const { plan: prepared, pruneUnused } = yield* preparePrivateFileMounts(
    logicalPlan,
    options.ctx,
    options.userDataRoot,
    (options.dialect ?? libpodLifecycleDialect).engine,
  );
  const plan = yield* prepareContainerHelperMounts(prepared, options);
  const deps = bringUpDeps(api, options, plan);

  const networkNames = new Set(
    Object.values(plan.services).flatMap((service) =>
      landoServiceNetworkAttachments(plan, service).map(({ name }) => name),
    ),
  );
  if (plan.identity?.dataRoot !== undefined && networkNames.has(LANDO_SHARED_CROSS_APP_NETWORK)) {
    return yield* new PlanReplanRequiredError({
      providerId: options.ctx.providerId,
      operation: "bringUp.network",
      app: plan.id,
      message: `A data-root scoped plan cannot join the historical ${LANDO_SHARED_CROSS_APP_NETWORK} bridge.`,
      remediation: "Plan the app again with this installation's shared network, then retry.",
    });
  }
  const externalNames = new Set(landoExternalNetworkNames(plan));
  for (const name of networkNames) {
    if (!externalNames.has(name)) continue;
    yield* preflightExternalNetwork(api, name, options.ctx, plan.identity?.dataRoot);
  }

  const { stales, inspectPlanned } = yield* readPlannedContainers(deps, api, plan);
  if (barrier !== undefined) {
    const existing = yield* Effect.forEach(Object.values(plan.services), inspectPlanned);
    if (stales.length !== 0 || existing.some(({ exists }) => exists))
      return yield* seedPreparationRefused(
        options.ctx.providerId,
        "A target service container already exists.",
      );
  }
  // Everything a start needs is resolved before the stale containers go.
  const decided =
    barrier === undefined
      ? yield* decideServiceChanges(serviceChangeReads(deps, plan, inspectPlanned))
      : undefined;
  const jobConsumers = new Set(Object.values(plan.services).flatMap(oneShotJobConsumers));
  const idleJobs = new Set<ServiceName>();
  for (const service of decided === undefined ? [] : Object.values(plan.services)) {
    const { change, idle } = decided?.get(service.name) ?? { change: { action: "create" as const } };
    if (idle === true) {
      idleJobs.add(service.name);
      continue;
    }
    if (change.action === "create" || change.action === "replace")
      yield* prepareCreationEnvironment(deps, plan, service);
    if (change.action !== "keep") yield* prepareSecretFiles(deps, service);
  }
  const staleNameChanged = (yield* bringDownStaleServiceContainers(api, options.ctx, plan, {
    containers: stales,
    disposition: "remove",
  })).changed;

  for (const name of networkNames) {
    const authored = plan.networking?.authoredNetworks?.find((network) => network.name === name);
    if (authored?.external === true) continue;
    if (authored !== undefined) {
      yield* creationEligibility(plan);
      yield* ensureAuthoredNetwork(
        api,
        { plan, network: authored, adoptionReceipts: options.adoptionReceipts },
        options.ctx,
      );
    } else {
      const id = yield* ensureNetwork(deps, name, plan);
      if (id !== undefined && isSharedNetwork(plan, name)) deps.networkIds.set(name, id);
    }
  }
  const createdVolumes: VolumeCreationFact[] = [];
  for (const store of plan.stores) {
    for (const fact of yield* ensureVolume(deps, plan, store)) {
      if (options.onVolumeCreated !== undefined) yield* options.onVolumeCreated(fact);
      createdVolumes.push(fact);
    }
  }
  yield* initializeFreshVolumeRoots({
    plan,
    ...(options.completionPlan === undefined ? {} : { fullPlan: options.completionPlan }),
    ...(barrier === undefined ? {} : { seed: barrier }),
    stores: plan.stores,
    api,
    ctx: options.ctx,
    dialect: options.dialect ?? libpodLifecycleDialect,
    ...(options.endpointNamespace === undefined ? {} : { endpointNamespace: options.endpointNamespace }),
    ...(options.locateVolume === undefined ? {} : { locateVolume: options.locateVolume }),
    ...(options.resolveContainerHelper === undefined
      ? {}
      : { resolveContainerHelper: options.resolveContainerHelper }),
    ...(options.helperTarget === undefined ? {} : { helperTarget: options.helperTarget }),
    ...(options.ensureImage === undefined ? {} : { ensureImage: options.ensureImage }),
    ensuredImages: deps.ensuredImages,
    redactor: deps.redactor,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (barrier !== undefined) {
    yield* barrier.seed(createdVolumes);
    return { changed: createdVolumes.length !== 0, createdVolumes };
  }
  const startedIds = new Map<ServiceName, string>();
  const startedIncarnations = new Map<ServiceName, IncarnationSnapshot>();
  const previousDependencyExitCodes = new Map<ServiceName, number>();
  const withPreviousExit = (service: ServiceName, exit: DependencyExit): DependencyExit => {
    const previousExitCode = previousDependencyExitCodes.get(service);
    return previousExitCode === undefined ? exit : { ...exit, previousExitCode };
  };
  const scheduledPlan =
    idleJobs.size === 0
      ? plan
      : {
          ...plan,
          services: Object.fromEntries(
            Object.values(plan.services)
              .filter((service) => !idleJobs.has(service.name))
              .map((service) => [
                service.name,
                { ...service, dependsOn: service.dependsOn.filter((edge) => !idleJobs.has(edge.service)) },
              ]),
          ),
        };
  // Services this apply does not name, so their gates can be probed without changing them.
  const gatePlan =
    options.completionPlan === undefined
      ? plan
      : { ...plan, services: { ...options.completionPlan.services, ...plan.services } };
  const { activationServices } = options;
  const result = yield* runServiceStartSchedule<BringUpError, never>(scheduledPlan, {
    ...(activationServices === undefined
      ? {}
      : {
          activationPlan: {
            ...gatePlan,
            services: Object.fromEntries(
              Object.entries(gatePlan.services).filter(([name]) =>
                activationServices.includes(ServiceName.make(name)),
              ),
            ),
          },
        }),
    redactor: deps.redactor,
    redactProbeError: (error) =>
      deps.redactor.redactString(
        typeof error === "string"
          ? error
          : typeof error === "object" &&
              error !== null &&
              "message" in error &&
              typeof error.message === "string"
            ? error.message
            : "Readiness attempt infrastructure failure.",
      ),
    startService: Effect.fnUntraced(function* (service, admit) {
      if (options.signal?.aborted === true) {
        return yield* Effect.interrupt;
      }
      const started = yield* startService(deps, plan, plan.services[service.name] ?? service, {
        inspected: jobConsumers.has(service.name) ? decided?.get(service.name)?.inspected : undefined,
        continueDependencies: interruptOnAbort(
          Effect.gen(function* (): Effect.fn.Return<StartResult | undefined, BringUpError> {
            const admission = yield* admit;
            if (admission._tag === "Blocked") return { changed: false, gateBlocked: true };
            const continuation = options.continueHealthyDependency;
            if (continuation === undefined) return undefined;
            for (const edge of admission.greenDependencies) {
              const containerId = startedIds.get(edge.service);
              if (containerId === undefined) {
                if (!edge.required) continue;
                return yield* new ProviderInternalError({
                  providerId: options.ctx.providerId,
                  operation: "bringUp.continueHealthyDependency",
                  message: `Could not prove the native identity of ${edge.service} before starting ${service.name}.`,
                  remediation:
                    "Inspect the provider state, then retry the same command with the same selection.",
                });
              }
              const error = yield* continuation({
                consumer: service.name,
                dependency: edge.service,
                containerId,
                createdVolumes,
              });
              if (error !== undefined && edge.required)
                return { changed: false, continuationFailure: { dependency: edge.service, error } };
            }
          }),
          options.signal,
        ),
      }).pipe(
        Effect.catchCause((cause) =>
          options.signal?.aborted === true ? Effect.interrupt : Effect.failCause(cause),
        ),
      );
      if (started.startedIdentity !== undefined) {
        startedIds.set(service.name, started.startedIdentity);
        if (started.startedIncarnation !== undefined)
          startedIncarnations.set(service.name, started.startedIncarnation);
      }
      if (started.gateBlocked === true) return { changed: started.changed, gateBlocked: true };
      if (started.continuationCause !== undefined)
        return { changed: started.changed, continuationCause: started.continuationCause };
      if (started.continuationFailure !== undefined)
        return { changed: started.changed, continuationFailure: started.continuationFailure };
      if (started.dependencyUnavailable !== undefined)
        return { changed: started.changed, dependencyUnavailable: started.dependencyUnavailable };
      const failure = started.startFailure;
      if (failure === undefined) return { changed: started.changed };
      const containerId = started.startedIdentity;
      const terminalExit = containerId === undefined ? undefined : startFailureExit(failure, containerId);
      if (terminalExit === undefined)
        return { changed: started.changed, dependencyUnavailable: { reason: "unverified" as const } };
      return { changed: started.changed, terminalExit };
    }),
    observeUnscheduledDependency: Effect.fnUntraced(function* (name): Effect.fn.Return<
      UnscheduledDependency,
      ProviderError
    > {
      const service = gatePlan.services[name];
      if (service === undefined) return { _tag: "Unplanned" };
      const container = containerName(plan, service);
      const inspected = yield* inspectContainer(deps, container);
      // A service this activation started keeps its exit evidence.
      if (!inspected.exists || (!inspected.running && activationServices?.includes(name) !== true))
        return { _tag: "Stopped" };
      const nativeId = yield* verifiedNativeId(
        JSON.stringify(inspected.body),
        containerOwnershipLabels(plan, service.name),
        options.ctx,
        { kind: "container", name: container, receipts: options.adoptionReceipts ?? [] },
      );
      // The exit watch and host probe follow this incarnation, as they do a started one.
      startedIds.set(service.name, nativeId);
      if (inspected.labels?.[PARKED_LABEL] === "true") return { _tag: "Parked" };
      const observed = startObservation(inspected.body);
      const exit = terminalDependency(observed, nativeId);
      if (exit !== undefined) return { _tag: "Exited", service, exit };
      startedIncarnations.set(service.name, observationIncarnation(nativeId, observed));
      return { _tag: "Running", service };
    }),
    checkHostProbeGreen: Effect.fnUntraced(function* (service): Effect.fn.Return<
      HostProbeObservation,
      ProviderError
    > {
      const nativeId = startedIds.get(service.name);
      if (nativeId === undefined) return { _tag: "Retry", dependencyUnavailable: { reason: "missing" } };
      const observed = yield* inspectDependency(deps, { plan, service, nativeId });
      if (observed._tag === "Unavailable")
        return { _tag: "Retry", dependencyUnavailable: { reason: observed.reason } };
      if (observed._tag === "TimedOut") return { _tag: "Retry", timedOut: true };
      if (observed.state.status === "running") return { _tag: "Running" };
      const exit = terminalDependency(observed.state, nativeId);
      return exit === undefined
        ? { _tag: "Retry" }
        : { _tag: "Terminal", exit: withPreviousExit(service.name, exit) };
    }),
    watchDependencyExit: Effect.fnUntraced(function* (service): Effect.fn.Return<
      DependencyWatchResult,
      ProviderError
    > {
      const nativeId = startedIds.get(service.name);
      if (nativeId === undefined) return { _tag: "Disarmed", reason: "unverified" };
      let armed = startedIncarnations.get(service.name);
      if (armed === undefined) {
        const observed = yield* inspectDependency(deps, { plan, service, nativeId });
        if (observed._tag !== "Observed")
          return {
            _tag: "Disarmed",
            reason: observed._tag === "Unavailable" ? observed.reason : "unverified",
          };
        const exit = terminalDependency(observed.state, nativeId);
        if (exit !== undefined) return { _tag: "Terminal", exit };
        if (observed.state.status === "unknown") return { _tag: "Disarmed" };
        armed = observationIncarnation(nativeId, observed.state);
        startedIncarnations.set(service.name, armed);
      }
      type WatchInspection =
        | { readonly _tag: "Terminal"; readonly exit: DependencyExit }
        | { readonly _tag: "Disarmed"; readonly reason: DependencyUnavailableReason }
        | { readonly _tag: "Rearm"; readonly incarnation: IncarnationSnapshot }
        | { readonly _tag: "Inconclusive" };
      while (true) {
        const waited = yield* waitNativeContainer(nativeId, {
          api,
          ctx: options.ctx,
          dialect: (options.dialect ?? libpodLifecycleDialect).wait,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        if (waited._tag === "Missing") return { _tag: "Disarmed", reason: "missing" };
        const waitedExitCode = waited.exitCode;
        let progress: RestartProgress | undefined;
        let progressAt: number | undefined;
        const inspectOnce = inspectDependency(deps, { plan, service, nativeId }).pipe(
          Effect.flatMap((observed) =>
            Effect.gen(function* (): Effect.fn.Return<WatchInspection> {
              if (observed._tag === "Unavailable") return { _tag: "Disarmed", reason: observed.reason };
              if (observed._tag === "TimedOut") return { _tag: "Inconclusive" };
              const state = observed.state;
              const incarnation = observationIncarnation(nativeId, state);
              if (state.status === "running") {
                const verdict = armed === undefined ? "different" : compareIncarnations(armed, incarnation);
                if (verdict === "restarted") return { _tag: "Rearm", incarnation };
                // A running observation is not continuous exit evidence; an unprovable identity disarms.
                progressAt = undefined;
                return verdict === "different"
                  ? { _tag: "Disarmed", reason: "unverified" }
                  : { _tag: "Inconclusive" };
              }
              if (state.status !== "exited" && state.status !== "dead") {
                // Restarting, created, and other non-exit observations break the quiet window.
                progressAt = undefined;
                return { _tag: "Inconclusive" };
              }
              const exit = terminalDependency(state, nativeId);
              if (exit !== undefined) return { _tag: "Terminal", exit: withPreviousExit(service.name, exit) };
              const now = yield* Clock.currentTimeMillis;
              if (progressChanged(progress, incarnation)) {
                progress = mergeRestartProgress(progress, incarnation);
                progressAt = now;
              } else if (progressAt === undefined) {
                progressAt = now;
              }
              if (now - progressAt < DEPENDENCY_RESTART_QUIET_MS) return { _tag: "Inconclusive" };
              const settled = dependencyExitFromState(state, nativeId);
              return settled === undefined
                ? { _tag: "Inconclusive" }
                : { _tag: "Terminal", exit: withPreviousExit(service.name, settled) };
            }),
          ),
        );
        // The probe race owns the watch deadline: a restarting dependency or a crash loop can
        // outlast any fixed window. Terminal settlement of an expected or indeterminate exit needs
        // 5 s of continuous exited/dead observations with no restart count or start-time progress.
        const inspected = yield* runProbeDetailed(
          {
            id: `dependency-exit:${String(service.name)}`,
            policy: {
              maxAttempts: Number.MAX_SAFE_INTEGER,
              delay: Duration.millis(DEPENDENCY_RESTART_INSPECTION_INTERVAL_MS),
              backoff: "fixed",
            },
            classify: (step: WatchInspection) => (step._tag === "Inconclusive" ? "red" : "green"),
          },
          inspectOnce,
        );
        const step = inspected.last?.value;
        if (step === undefined || step._tag === "Inconclusive")
          return { _tag: "Disarmed", reason: "unverified" };
        if (step._tag === "Terminal") return { _tag: "Terminal", exit: step.exit };
        if (step._tag === "Disarmed") return { _tag: "Disarmed", reason: step.reason };
        previousDependencyExitCodes.set(service.name, waitedExitCode);
        armed = step.incarnation;
        startedIncarnations.set(service.name, step.incarnation);
      }
    }),
    execHealthcheck: (service, probe) =>
      interruptOnAbort(
        options.executeReadinessAttempt !== undefined
          ? options.executeReadinessAttempt(service.name, probe)
          : Effect.fromResult(
              Result.mapError(
                compileServiceProbe(probe, gatePlan, service),
                () =>
                  new ServiceExecError({
                    providerId: options.ctx.providerId,
                    service: String(service.name),
                    operation: "readiness",
                    message: "The service readiness command could not be compiled.",
                    remediation: "Supply a command and a declared listener in the application plan.",
                  }),
              ),
            ).pipe(
              Effect.flatMap((command) =>
                command === undefined
                  ? Effect.fail(unsupportedHealthcheckTarget(service.name, probe))
                  : exec(
                      gatePlan,
                      {
                        app: plan.id,
                        service: service.name,
                        plan: gatePlan,
                        ...(probe.user === undefined ? {} : { user: probe.user }),
                      },
                      {
                        command: [...command],
                        raw: true,
                        ...(options.signal === undefined ? {} : { signal: options.signal }),
                      },
                      {
                        api,
                        ctx: options.ctx,
                        resolveContainerHelper: options.resolveContainerHelper,
                        helperTarget: options.helperTarget,
                        ...(options.crunExecDenied === undefined
                          ? {}
                          : { crunExecDenied: options.crunExecDenied }),
                      },
                    ),
              ),
            ),
        options.signal,
      ),
    waitForExit: Effect.fnUntraced(function* (service): Effect.fn.Return<
      CompletionWaitResult,
      ProviderError
    > {
      const nativeId = startedIds.get(service.name);
      if (nativeId === undefined) return { dependencyUnavailable: { reason: "missing" } };
      const waited = yield* waitNativeContainer(nativeId, {
        api,
        ctx: options.ctx,
        dialect: (options.dialect ?? libpodLifecycleDialect).wait,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }).pipe(
        Effect.onInterrupt(() =>
          plan.services[service.name] === undefined
            ? Effect.void
            : stopCompletionJob(
                deps,
                {
                  appId: plan.id,
                  providerId: plan.provider,
                  service: service.name,
                  containerId: nativeId,
                },
                service,
              ).pipe(Effect.catchCause((cause) => Effect.failCause(annotateFailureRole(cause, "cleanup")))),
        ),
      );
      if (waited._tag === "Missing") return { dependencyUnavailable: { reason: "missing" } };
      // The completion verdict is final, so a slow engine gets the whole inspect rather than a sampling bound.
      const inspected = yield* sanitizeDependencyInspect(
        deps,
        inspectStartedContainer(deps, { plan, service, nativeId }),
      );
      if (inspected._tag === "Unavailable") return { dependencyUnavailable: { reason: inspected.reason } };
      const observed = inspected.state;
      const since = "since" in observed && observed.since !== undefined ? { since: observed.since } : {};
      const restartCount =
        "restartCount" in observed && observed.restartCount !== undefined
          ? { restartCount: observed.restartCount }
          : {};
      if (observed.status === "dead") {
        return {
          dependencyExit: { status: "dead", containerId: nativeId, ...since, ...restartCount },
        };
      }
      if (observed.status === "exited") {
        const exitCode = observed.exitCode;
        // Conflicting wait/inspect codes cannot prove completion.
        if (exitCode !== undefined && exitCode !== waited.exitCode) {
          return { dependencyUnavailable: { reason: "unverified" } };
        }
        return {
          dependencyExit: {
            status: "exited",
            containerId: nativeId,
            ...since,
            ...restartCount,
            ...(exitCode === undefined ? {} : { exitCode }),
          },
        };
      }
      return { dependencyUnavailable: { reason: "unverified" } };
    }),
  }).pipe(
    Effect.catchCause((cause) => {
      const reason = unscopedFailureReason(cause);
      return reason?._tag === "Fail"
        ? captureStartFailure(deps, plan, reason.error)
        : Effect.failCause(cause);
    }),
  );

  if (result._tag === "Cycle") {
    return yield* Effect.fail(
      new ProviderInternalError({
        providerId: options.ctx.providerId,
        operation: "bringUp.schedule",
        message: `provider-${options.ctx.providerId} bringUp service schedule contains a dependency cycle.`,
        remediation: deps.remediation,
        details: redactDetails({ edges: result.edges }, deps.redactor),
      }),
    );
  }
  const continuationError = result.blocked.find(
    (service) => service.continuationError !== undefined,
  )?.continuationError;
  if (continuationError !== undefined)
    return yield* options.signal?.aborted === true
      ? Effect.interrupt
      : Effect.fail(redactProviderError(continuationError, deps.redactor));
  const [blocked] = result.blocked;
  if (blocked !== undefined) {
    const aborted = options.signal?.aborted === true;
    const service = plan.services[ServiceName.make(blocked.service)];
    const dependency = gatePlan.services[ServiceName.make(blocked.dependency)];
    const stopped = blocked.dependencyStopped === true;
    const exit = blocked.dependencyExit;
    const exitCode = exit === undefined ? blocked.lastExitCode : exit.exitCode;
    const diagnoseListener =
      exit === undefined &&
      blocked.dependencyUnavailable === undefined &&
      !stopped &&
      blocked.unmetGate.endsWith(":healthy");
    const capture =
      aborted || dependency === undefined || blocked.dependencyUnavailable !== undefined || stopped
        ? Effect.succeed(undefined)
        : captureServiceLogTail(deps, plan, dependency, {
            ...(exit === undefined ? {} : { exit }),
            ...(exitCode === undefined ? {} : { exitCode }),
            ...(blocked.timedOut === true ? { timedOut: true } : {}),
          });
    const observation =
      aborted || dependency === undefined || !diagnoseListener
        ? Effect.succeed(undefined)
        : observeTcpListener(dependency, (command) =>
            execStream(gatePlan, { app: plan.id, service: dependency.name, plan: gatePlan }, command, {
              api,
              ctx: options.ctx,
              ...(options.crunExecDenied === undefined ? {} : { crunExecDenied: options.crunExecDenied }),
            }),
          );
    return yield* Effect.all([Effect.exit(capture), observation], { concurrency: "unbounded" }).pipe(
      Effect.flatMap(([captured, listener]): Effect.Effect<never, BringUpError> => {
        if (options.signal?.aborted === true) return Effect.interrupt;
        if (service === undefined) {
          return Effect.fail(
            new ProviderInternalError({
              providerId: options.ctx.providerId,
              operation: "bringUp.schedule",
              message: `provider-${options.ctx.providerId} bringUp schedule blocked an unknown service.`,
              remediation: deps.remediation,
              details: redactDetails(blocked, deps.redactor),
            }),
          );
        }
        const diagnostic =
          listener !== undefined && dependency !== undefined
            ? listenerDiagnostic(listener, dependency)
            : undefined;
        const action =
          diagnostic?.action ?? (diagnoseListener ? listenerAuthorityAction(dependency) : undefined);
        const unavailable = blocked.dependencyUnavailable;
        const stoppedFinding =
          blocked.dependencyParked === true
            ? parkedDependencyFinding(blocked.dependency)
            : `Dependency ${blocked.dependency} is not running, and this operation does not start it. `;
        const exitMessage =
          exit === undefined
            ? unavailable === undefined
              ? stopped
                ? stoppedFinding
                : ""
              : `Dependency ${blocked.dependency} was ${unavailable.reason}. `
            : dependencyExitMessage(blocked.dependency, exit);
        const evidence = Exit.isSuccess(captured) ? captured.value : undefined;
        const { dataVersion, logTail } = evidence ?? {};
        const details =
          exit !== undefined
            ? dependencyExitDetails(blocked.dependency, blocked.unmetGate, exit)
            : unavailable !== undefined
              ? {
                  dependencyUnavailable: {
                    service: blocked.dependency,
                    gate: blocked.unmetGate,
                    reason: unavailable.reason,
                  },
                }
              : stopped
                ? {
                    dependencyStopped: {
                      service: blocked.dependency,
                      gate: blocked.unmetGate,
                      ...(blocked.dependencyParked === true ? { parked: true } : {}),
                    },
                  }
                : blocked.lastError === undefined
                  ? undefined
                  : { readinessFailure: blocked.lastError };
        const error = podmanFailure(deps, {
          service,
          operation: DEPENDENCY_GATE_OPERATION,
          message: `${exitMessage}${diagnostic === undefined ? "" : `Dependency ${blocked.dependency}: ${diagnostic.finding}. `}Service ${blocked.service} could not start because dependency gate ${blocked.unmetGate} was not satisfied.`,
          remediation: stopped
            ? unscheduledDependencyRemediation(plan, blocked.dependency)
            : dataVersion !== undefined && dependency !== undefined
              ? deps.redactor.redactString(
                  `Run \`${startupLogsCommand(plan, dependency.name)}\` to inspect the failure. ${dataVersionRemediation(plan, dependency, dataVersion)}`,
                )
              : `${action === undefined ? "" : `${deps.redactor.redactString(action)}\n`}${diagnostic?.authority === undefined ? "" : `${deps.redactor.redactString(diagnostic.authority)}\n`}${dependencyGateRemediation(plan, blocked.dependency)}`,
          ...(dataVersion === undefined ? {} : { dataVersion: dataVersion.finding }),
          ...(listener === undefined ? {} : { listener }),
          ...(details === undefined ? {} : { details }),
          ...(logTail === undefined ? {} : { logTail }),
        });
        return Exit.isFailure(captured)
          ? Effect.failCause(mergeFailure(Cause.fail(error), captured.cause, "cleanup"))
          : Effect.fail(error);
      }),
    );
  }

  if (options.signal?.aborted !== true) yield* pruneUnused;

  return {
    changed: result.changed || staleNameChanged || createdVolumes.length > 0,
    createdVolumes,
    ...(deps.changes.size === 0 ? {} : { services: Object.fromEntries(deps.changes) }),
  };
});

/**
 * The create request for a one-off copy of one planned service: its image, mounts, environment,
 * and user, with the step's argv in place of the service process. Ports, healthcheck, restart
 * policy, and app network aliases are left out, so peers never resolve it as the service. Creates
 * only the planned volumes the service mounts, reporting each verified creation like apply does.
 */
export const prepareEphemeralServiceRun = Effect.fn("RuntimeProvider.prepareEphemeralServiceRun")(function* (
  logicalPlan: AppPlanBase,
  target: { readonly service: ServiceName; readonly user?: string },
  command: CommandSpec,
  options: BringUpOptions,
): Effect.fn.Return<
  { readonly spec: EphemeralRunSpec; readonly create: ServiceRunCreate },
  BringUpError,
  Scope.Scope
> {
  const api = options.api;
  if (api?.request === undefined) return yield* Effect.fail(missingApi(options.ctx, "runEphemeralService"));
  const prepared = yield* prepareEphemeralPrivateFileMounts(
    logicalPlan,
    target.service,
    options.ctx,
    options.userDataRoot,
    (options.dialect ?? libpodLifecycleDialect).engine,
  );
  const plan = yield* prepareContainerHelperMounts(prepared, options);
  const service = plan.services[target.service];
  if (service === undefined)
    return yield* Effect.fail(
      new ProviderInternalError({
        providerId: options.ctx.providerId,
        operation: "runEphemeralService",
        message: `Service ${target.service} is not in the app plan.`,
        remediation: "Plan the app again with `lando start`, then retry.",
      }),
    );
  const deps: BringUpDeps = {
    api,
    options,
    remediation: applyRemediationFor(plan),
    creationEnvironments: new Map(),
    secretFiles: new Map(),
    secretFileChanges: new Map(),
    changes: new Map(),
    networkIds: new Map(),
    startExits: new Map(),
    redactor: redactorFor(options.ctx),
    ensuredImages: new Map(),
    warnedVolumes: new Set(),
  };
  // Before a volume is created: a missing secret must leave nothing behind.
  const secretFiles = yield* prepareSecretFiles(deps, service);
  const mounted = new Set(service.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.store] : [])));
  const mountedStores = plan.stores.filter((store) => mounted.has(store.name));
  for (const store of mountedStores) {
    for (const fact of yield* ensureVolume(deps, plan, store)) {
      if (options.onVolumeCreated !== undefined) yield* options.onVolumeCreated(fact);
    }
  }
  yield* initializeFreshVolumeRoots({
    plan,
    stores: mountedStores,
    services: [service],
    api,
    ctx: options.ctx,
    dialect: options.dialect ?? libpodLifecycleDialect,
    ...(options.endpointNamespace === undefined ? {} : { endpointNamespace: options.endpointNamespace }),
    ...(options.locateVolume === undefined ? {} : { locateVolume: options.locateVolume }),
    ...(options.resolveContainerHelper === undefined
      ? {}
      : { resolveContainerHelper: options.resolveContainerHelper }),
    ...(options.helperTarget === undefined ? {} : { helperTarget: options.helperTarget }),
    ...(options.ensureImage === undefined ? {} : { ensureImage: options.ensureImage }),
    ensuredImages: deps.ensuredImages,
    redactor: deps.redactor,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const serviceEnvironment = yield* prepareCreationEnvironment(deps, plan, service);
  const image = yield* prepareCreateImage(deps, service);
  const lowering = lowerServiceCreate(plan, service, deps.options.dialect ?? libpodLifecycleDialect, {
    stage: "prepared",
    endpoints: [],
  });
  if (Result.isFailure(lowering)) return yield* loweringStartFailure(deps, service, lowering.failure);
  const lowered = lowering.success;
  const createUser = target.user ?? (yield* resolvedCreateUser(deps, lowered.user, image.config?.user));
  const environment = withPathEntries(
    service,
    { ...serviceEnvironment, ...command.env },
    image.config?.environment,
  );
  const built = yield* Effect.try({
    try: () =>
      buildServiceCreateRequest(plan, service, lowered, {
        name: "",
        environment,
        ...(createUser === undefined ? {} : { createUser }),
        onMissingArtifact: (artifact) => {
          throw podmanFailure(deps, {
            service,
            operation: "runEphemeralService.artifact",
            message: `provider-${deps.options.ctx.providerId} runs a service step only from a built artifact reference.`,
            details: { artifact },
          });
        },
      }),
    catch: (cause) =>
      cause instanceof ServiceStartError
        ? cause
        : podmanFailure(deps, {
            service,
            operation: "runEphemeralService.create",
            message: `Failed to build the provider-${deps.options.ctx.providerId} create payload for a ${service.name} step.`,
            cause,
          }),
  });
  if (Result.isFailure(built)) return yield* loweringStartFailure(deps, service, built.failure);
  const {
    ExposedPorts: _exposed,
    Healthcheck: _healthcheck,
    NetworkingConfig: _networking,
    HostConfig: hostConfig,
    ...body
  } = built.success.body;
  const {
    PortBindings: _ports,
    RestartPolicy: _restart,
    ...hostConfigBody
  } = typeof hostConfig === "object" && hostConfig !== null
    ? Object.fromEntries(Object.entries(hostConfig))
    : {};
  const query = new URLSearchParams(built.success.path.slice(built.success.path.indexOf("?") + 1));
  const artifact = service.artifact?.kind === "ref" ? service.artifact.ref : "";
  return {
    spec: {
      owner: { app: plan.id, plan },
      image: artifact,
      command: command.command,
      env: environment,
      ...(createUser === undefined ? {} : { user: createUser }),
    },
    create: {
      request: (name) => {
        query.set("name", name);
        return {
          path: `/containers/create?${query.toString()}`,
          body: {
            ...body,
            // Exec semantics: the image entrypoint and the service-run supervisor never run.
            Entrypoint: [],
            Cmd: [...command.command],
            ...(command.cwd === undefined ? {} : { WorkingDir: command.cwd }),
            ...(command.tty === true ? { Tty: true } : {}),
          },
          hostConfig: hostConfigBody,
        };
      },
      labels: secretLabels(service),
      beforeStart: (name) =>
        writeSecretFiles({
          container: name,
          files: secretFiles,
          request: (input) => request(deps, input),
          failure: (message, remediation) =>
            podmanFailure(deps, {
              service,
              operation: "runEphemeralService.secretFiles",
              message,
              ...(remediation === undefined ? {} : { remediation }),
            }),
        }),
    },
  };
});
