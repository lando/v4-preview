import type { AppPlanBase, EndpointPlan, PublishedEndpoint, ServicePlan } from "@lando/sdk/schema";
import { Result } from "effect";
import { materializeServiceProcess } from "./command-supervision.ts";
import { ContainerPlanError } from "./container-plan-error.ts";
import { withContainerSysctls } from "./container-sysctls.ts";
import { CREATE_CONFIG_LABEL, createConfigFingerprint } from "./create-fingerprint.ts";
import { type EngineDialect, type LifecycleDialect, libpodLifecycleDialect } from "./dialect.ts";
import type { DockerFeatureApiVersion, EngineHttpRequest } from "./engine-api.ts";
import {
  literalServiceEnvironment,
  requireAssignableEnvironmentNames,
  requireCurrentCreationPlan,
} from "./environment-values.ts";
import { physicalPublications } from "./physical-publications.ts";
import { serviceCreateLabels } from "./service-create-labels.ts";
import {
  type CreatePublication,
  type CreateStop,
  type ServiceCreateLowering,
  lowerServiceCreate,
} from "./service-create-lowering.ts";
import type { ServiceLoweringError } from "./service-lowering-error.ts";

export const envArrayFromRecord = (environment: Readonly<Record<string, string>>): ReadonlyArray<string> =>
  Object.entries(environment).map(([key, value]) => `${key}=${value}`);

const portBindings = (
  publications: ReadonlyArray<CreatePublication>,
): Record<string, ReadonlyArray<Record<string, string>>> => {
  const grouped = new Map<string, Array<Record<string, string>>>();
  for (const publication of publications) {
    const key = `${publication.port}/${publication.transport}`;
    const binding = {
      HostIp: publication.bindAddress,
      HostPort: publication.hostPort === undefined ? "" : String(publication.hostPort),
    };
    const existing = grouped.get(key);
    if (existing === undefined) grouped.set(key, [binding]);
    else existing.push(binding);
  }
  return Object.fromEntries(grouped);
};

export const containerPortBindings = (
  endpoints: ReadonlyArray<PublishedEndpoint>,
): Record<string, ReadonlyArray<Record<string, string>>> => portBindings(physicalPublications(endpoints));

const fingerprintedLabels = (
  plan: AppPlanBase,
  service: ServicePlan,
  options: { readonly labels: Readonly<Record<string, string>>; readonly engine: EngineDialect },
): Result.Result<Record<string, string>, ServiceLoweringError> =>
  Result.map(createConfigFingerprint(plan, service, options.labels, options.engine), (fingerprint) => ({
    ...options.labels,
    [CREATE_CONFIG_LABEL]: fingerprint,
  }));

export const commonContainerLabels = (
  plan: AppPlanBase,
  service: ServicePlan,
  extra: Readonly<Record<string, string>> = {},
  engine: EngineDialect = "libpod",
): Result.Result<Record<string, string>, ServiceLoweringError> =>
  fingerprintedLabels(plan, service, {
    labels: serviceCreateLabels(plan, service, extra).planned,
    engine,
  });

/** `HostConfig` without Compose knobs, which apply merges over it. */
const createHostConfig = (lowered: ServiceCreateLowering): Record<string, unknown> => {
  const { binds, mounts, tmpfs } = lowered.mounts;
  const ports = portBindings(lowered.publications);
  return {
    ...(Object.keys(ports).length > 0 ? { PortBindings: ports } : {}),
    ...(lowered.init === undefined ? {} : { Init: lowered.init }),
    ...(binds.length > 0 ? { Binds: binds } : {}),
    ...(mounts.length > 0 ? { Mounts: mounts } : {}),
    ...(Object.keys(tmpfs).length > 0 ? { Tmpfs: tmpfs } : {}),
    ...(lowered.extraHosts.length === 0 ? {} : { ExtraHosts: lowered.extraHosts }),
    ...(lowered.usernsMode === undefined ? {} : { UsernsMode: lowered.usernsMode }),
  };
};

const lowerPrepared = (
  plan: AppPlanBase,
  service: ServicePlan,
  dialect: LifecycleDialect,
  endpoints?: ReadonlyArray<EndpointPlan>,
) =>
  lowerServiceCreate(plan, service, dialect, {
    stage: "prepared",
    ...(endpoints === undefined ? {} : { endpoints }),
  });

interface ContainerHostConfigOptions {
  /** Local endpoint copy for the create body. Does not rewrite desired state. */
  readonly endpoints?: ReadonlyArray<EndpointPlan>;
}

export const containerHostConfigFragment = (
  plan: AppPlanBase,
  service: ServicePlan,
  options: ContainerHostConfigOptions = {},
): Result.Result<Record<string, unknown>, ServiceLoweringError> =>
  Result.map(lowerPrepared(plan, service, libpodLifecycleDialect, options.endpoints), createHostConfig);

/** What apply resolves before it creates the container; the lowering holds every other fact. */
export interface CreateMaterials {
  readonly environment?: Readonly<Record<string, string>>;
  /**
   * Identity the container is created as. A project-user create always names
   * one explicitly: without it a keep-id container runs as the mapped id
   * instead of the image's own user.
   */
  readonly createUser?: string;
  /**
   * The final image's own ENTRYPOINT, read at create only when a supervised
   * service wraps it. Absent and null both mean the image has none.
   */
  readonly imageEntrypoint?: ReadonlyArray<string> | null;
  readonly onMissingArtifact?: (artifact: ServicePlan["artifact"]) => never;
}

interface ContainerCreateBodyOptions extends CreateMaterials {
  readonly name?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly hostConfig?: Record<string, unknown>;
  readonly networkingConfig?: Record<string, unknown>;
}

const missingArtifact = (artifact: ServicePlan["artifact"]): never => {
  throw new ContainerPlanError("Container create requires a pre-built artifact reference.", { artifact });
};

const createBody = (
  plan: AppPlanBase,
  service: ServicePlan,
  lowered: ServiceCreateLowering,
  options: ContainerCreateBodyOptions,
): Result.Result<Record<string, unknown>, ServiceLoweringError> =>
  Result.gen(function* () {
    requireCurrentCreationPlan(plan);
    requireAssignableEnvironmentNames(plan, service, options.environment);
    const artifact = service.artifact;
    if (artifact?.kind !== "ref") {
      return (options.onMissingArtifact ?? missingArtifact)(artifact);
    }
    const process = materializeServiceProcess(lowered.process, options.imageEntrypoint);
    const user = options.createUser ?? (lowered.user.source === "plan" ? lowered.user.user : undefined);
    const exposedPorts = Object.fromEntries(lowered.exposedPorts.map((key) => [key, {}]));
    return {
      ...(options.name === undefined ? {} : { name: options.name }),
      Image: artifact.ref,
      Hostname: lowered.hostname,
      Env: envArrayFromRecord(options.environment ?? literalServiceEnvironment(service)),
      Cmd: process.cmd,
      Entrypoint: process.entrypoint,
      WorkingDir: lowered.workingDir,
      ...(user ? { User: user } : {}),
      ...(lowered.healthcheck === undefined ? {} : { Healthcheck: lowered.healthcheck }),
      ...(Object.keys(exposedPorts).length > 0 ? { ExposedPorts: exposedPorts } : {}),
      Labels:
        options.labels ??
        (yield* fingerprintedLabels(plan, service, {
          labels: lowered.labels.planned,
          engine: lowered.engine,
        })),
      HostConfig: options.hostConfig ?? createHostConfig(lowered),
      ...(options.networkingConfig === undefined ? {} : { NetworkingConfig: options.networkingConfig }),
    };
  });

export const containerCreateBodyFragment = (
  plan: AppPlanBase,
  service: ServicePlan,
  options: ContainerCreateBodyOptions = {},
): Result.Result<Record<string, unknown>, ServiceLoweringError> =>
  Result.flatMap(lowerPrepared(plan, service, libpodLifecycleDialect), (lowered) =>
    createBody(plan, service, lowered, options),
  );

/** The request's stop fields: the realized stop knobs again, or the stop Lando sets in their place. */
const stopFields = (stop: CreateStop): Record<string, unknown> => {
  switch (stop.enforcedBy) {
    case "lando-service-run":
      return { StopSignal: stop.stop.signal.name, StopTimeout: stop.stop.timeoutSeconds };
    case "engine":
      return {
        ...(stop.signal === undefined ? {} : { StopSignal: stop.signal }),
        ...(stop.gracePeriodSeconds === undefined ? {} : { StopTimeout: stop.gracePeriodSeconds }),
      };
    default:
      return stop satisfies never;
  }
};

export interface ServiceCreateRequest {
  readonly path: EngineHttpRequest["path"];
  readonly body: Record<string, unknown>;
  readonly minimumApiVersions?: ReadonlyArray<DockerFeatureApiVersion>;
}

export const buildServiceCreateRequest = (
  plan: AppPlanBase,
  service: ServicePlan,
  lowered: ServiceCreateLowering,
  materials: CreateMaterials & { readonly name: string },
): Result.Result<ServiceCreateRequest, ServiceLoweringError> =>
  Result.map(
    createBody(plan, service, lowered, {
      ...materials,
      hostConfig: withContainerSysctls(lowered.engine, {
        ...createHostConfig(lowered),
        LogConfig: lowered.defaultLogConfig,
        ...lowered.knobs.hostConfig,
      }),
      networkingConfig: {
        EndpointsConfig: Object.fromEntries(
          lowered.networks.createBody.map(({ name, aliases }) => [
            name,
            { Aliases: aliases, ...(lowered.networks.gatewayPriority ? { GwPriority: 1 } : {}) },
          ]),
        ),
      },
    }),
    (fragment) => {
      const body = { ...fragment, ...lowered.knobs.topLevel, ...stopFields(lowered.stop) };
      const searchParams = new URLSearchParams({ name: materials.name, ...lowered.knobs.query });
      const mountsSubpath = lowered.mounts.mounts.some(
        (mount) => mount.Type === "volume" && mount.VolumeOptions !== undefined,
      );
      const minimumApiVersions: ReadonlyArray<DockerFeatureApiVersion> = [
        ...(lowered.networks.gatewayPriority ? (["1.48"] as const) : []),
        ...(mountsSubpath ? (["1.45"] as const) : []),
        ...(lowered.startIntervalNs === undefined ? [] : (["1.44"] as const)),
      ];
      return {
        body,
        path: `/containers/create?${searchParams.toString()}`,
        ...(minimumApiVersions.length === 0 ? {} : { minimumApiVersions }),
      };
    },
  );
