import { ProviderConfigError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type EndpointPlan,
  type EnvironmentValue,
  type ServiceNetworkAttachment,
  type ServicePlan,
  landoServiceNetworkAttachments,
} from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import {
  type CommandSupervisionStop,
  type ProcessStage,
  type ServiceProcessIntent,
  serviceProcessIntent,
} from "./command-supervision.ts";
import { type ContainerMountIntent, containerMountIntent } from "./container-mounts.ts";
import { serviceContainerName } from "./container-name.ts";
import { type ContainerHealthcheck, containerHealthcheck, nativeStartIntervalNs } from "./create-values.ts";
import type { ContainerLogConfig, LifecycleDialect } from "./dialect.ts";
import { PARKED_HEALTHCHECK, PARKED_PROCESS_KNOBS, PARKED_STOP } from "./parking.ts";
import { physicalListenerPorts, physicalPublications } from "./physical-publications.ts";
import { type PodmanComposeKnobRealization, realizePodmanComposeKnobs } from "./podman/compose-knobs.ts";
import { serviceProcessUser, serviceProjectUserMapping } from "./project-user-realization.ts";
import { type ServiceCreateLabels, serviceCreateLabels } from "./service-create-labels.ts";
import type { ServiceLoweringError } from "./service-lowering-error.ts";

export type CreateEnvironmentKind = "literal" | "secret" | "secret-text" | "route";

export type CreateUser =
  | { readonly source: "plan"; readonly user: string }
  | { readonly source: "image"; readonly readAtStart: boolean };

export type CreatePublication = ReturnType<typeof physicalPublications>[number];

/**
 * How the container stops. The engine delivers the authored stop knobs, or a parked holder's fixed
 * stop; Lando's supervisor relays a supervised service's own.
 */
export type CreateStop =
  | {
      readonly enforcedBy: "engine";
      readonly signal: string | undefined;
      readonly gracePeriodSeconds: number | undefined;
    }
  | { readonly enforcedBy: "lando-service-run"; readonly stop: CommandSupervisionStop };

export interface CreateNetworks {
  readonly createBody: ReadonlyArray<ServiceNetworkAttachment>;
  readonly afterCreate: ReadonlyArray<ServiceNetworkAttachment>;
  /** The create-body network carries the default gateway because others connect after it. */
  readonly gatewayPriority: boolean;
}

/**
 * Every create decision the plan determines. Apply materializes only what the plan cannot hold:
 * environment values, the image's user and entrypoint, prepared binds, assigned host ports, and
 * the create-config fingerprint label.
 */
export interface ServiceCreateLowering {
  readonly hostname: string;
  readonly process: ServiceProcessIntent;
  readonly user: CreateUser;
  readonly workingDir: string | undefined;
  readonly environment: ReadonlyArray<{ readonly name: string; readonly kind: CreateEnvironmentKind }>;
  readonly labels: ServiceCreateLabels;
  readonly exposedPorts: ReadonlyArray<string>;
  /** A publication without `hostPort` is assigned by the engine when the container is created. */
  readonly publications: ReadonlyArray<CreatePublication>;
  readonly mounts: ContainerMountIntent;
  readonly extraHosts: ReadonlyArray<string>;
  readonly usernsMode: string | undefined;
  readonly init: boolean | undefined;
  readonly healthcheck: ContainerHealthcheck | undefined;
  /** Native `StartInterval` nanoseconds; present even when the healthcheck is not native. */
  readonly startIntervalNs: number | undefined;
  readonly stop: CreateStop;
  readonly knobs: PodmanComposeKnobRealization;
  readonly defaultLogConfig: ContainerLogConfig;
  readonly networks: CreateNetworks;
}

export interface CreateLoweringInputs {
  readonly stage: ProcessStage;
  /** Endpoints with the host ports apply assigned; defaults to the plan's. */
  readonly endpoints?: ReadonlyArray<EndpointPlan>;
}

/** A renumbered numeric custom image runs as the host ids; a catalog image keeps its account name. */
export const projectUserNumericCreateUser = (service: ServicePlan): string | undefined => {
  const projectUser = service.projectUser;
  return projectUser !== undefined &&
    serviceProjectUserMapping(service) === "image-renumber" &&
    /^[0-9]+$/u.test(projectUser.name)
    ? `${projectUser.uid}:${projectUser.gid}`
    : undefined;
};

export const createUser = (service: ServicePlan): CreateUser => {
  const named =
    serviceProcessUser(service) ??
    projectUserNumericCreateUser(service) ??
    (service.user !== undefined && service.user.length > 0 ? service.user : undefined);
  return named === undefined
    ? { source: "image", readAtStart: service.projectUser !== undefined }
    : { source: "plan", user: named };
};

const environmentKind = (value: EnvironmentValue): CreateEnvironmentKind => {
  if (typeof value === "string") return "literal";
  switch (value._tag) {
    case "SecretRef":
      return "secret";
    case "BoundText":
      return "secret-text";
    case "RouteText":
      return "route";
    default:
      return value satisfies never;
  }
};

/** Docker honors one endpoint configuration at create; the rest are connected after it. */
export const createNetworks = (
  plan: AppPlanBase,
  service: ServicePlan,
  dialect: Pick<LifecycleDialect, "sharedNetworkAttachment">,
): CreateNetworks => {
  const attachments = landoServiceNetworkAttachments(plan, service);
  switch (dialect.sharedNetworkAttachment) {
    case "create-body":
      return { createBody: attachments, afterCreate: [], gatewayPriority: false };
    case "connect-after-create":
      return {
        createBody: attachments.slice(0, 1),
        afterCreate: attachments.slice(1),
        gatewayPriority: attachments.length > 0,
      };
    default:
      return dialect.sharedNetworkAttachment satisfies never;
  }
};

const createStop = (process: ServiceProcessIntent, knobs: PodmanComposeKnobRealization): CreateStop => {
  const { entrypoint } = process;
  switch (entrypoint.source) {
    case "supervised":
      return { enforcedBy: "lando-service-run", stop: entrypoint.stop };
    case "parked":
      return { enforcedBy: "engine", ...PARKED_STOP };
    case "image":
    case "plan": {
      const { StopSignal, StopTimeout } = knobs.topLevel;
      return {
        enforcedBy: "engine",
        signal: typeof StopSignal === "string" ? StopSignal : undefined,
        gracePeriodSeconds: typeof StopTimeout === "number" ? StopTimeout : undefined,
      };
    }
    default:
      return entrypoint satisfies never;
  }
};

export const lowerServiceCreate = (
  plan: AppPlanBase,
  service: ServicePlan,
  dialect: LifecycleDialect,
  inputs: CreateLoweringInputs = { stage: "planned" },
): Result.Result<ServiceCreateLowering, ServiceLoweringError> =>
  Result.gen(function* () {
    // A process failure is reported after the knobs, mounts, and healthcheck, as it always was.
    const decided = serviceProcessIntent(service, inputs.stage);
    // A parked holder neither realizes nor checks what it replaces.
    const parked = Result.isSuccess(decided) && decided.success.entrypoint.source === "parked";
    const knobs = yield* realizePodmanComposeKnobs(
      service,
      dialect.engine,
      parked ? PARKED_PROCESS_KNOBS : [],
    );
    const mounts = yield* containerMountIntent(plan, service, inputs.stage);
    const healthcheck = parked
      ? PARKED_HEALTHCHECK
      : yield* containerHealthcheck(service.healthcheck, plan, service);
    const startIntervalNs = parked ? undefined : yield* nativeStartIntervalNs(service);
    const process = yield* decided;
    const { projectUser } = service;
    return {
      hostname: serviceContainerName(plan, service.name),
      process,
      user: createUser(service),
      workingDir: service.workingDirectory,
      environment: Object.entries(service.environment).map(([name, value]) => ({
        name,
        kind: environmentKind(value),
      })),
      labels: serviceCreateLabels(plan, service),
      exposedPorts: physicalListenerPorts(service.endpoints),
      publications: physicalPublications(inputs.endpoints ?? service.endpoints),
      mounts,
      extraHosts: service.hostAliases.map(({ hostname, ip }) => `${hostname}:${ip}`),
      usernsMode:
        projectUser === undefined || serviceProjectUserMapping(service) === "image-renumber"
          ? undefined
          : `keep-id:uid=${projectUser.uid},gid=${projectUser.gid}`,
      init: service.init,
      healthcheck,
      startIntervalNs,
      stop: createStop(process, knobs),
      knobs,
      defaultLogConfig: dialect.defaultLogConfig,
      networks: createNetworks(plan, service, dialect),
    };
  });

/**
 * Provider-entry admission: every service of the incoming plan must lower before the provider
 * touches the engine, so a bad value in any service refuses the whole apply.
 */
export const validateServiceCreates = (plan: AppPlanBase, dialect: LifecycleDialect) =>
  Effect.forEach(
    Object.values(plan.services),
    (service) =>
      Effect.fromResult(
        Result.mapError(
          lowerServiceCreate(plan, service, dialect),
          (error) =>
            new ProviderConfigError({
              providerId: String(plan.provider),
              operation: `${error.fragment}.preflight`,
              message: `Service ${error.service}: ${error.message}`,
              remediation: error.remediation,
            }),
        ),
      ),
    { discard: true },
  );
