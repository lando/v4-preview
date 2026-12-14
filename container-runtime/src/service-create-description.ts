import type {
  AppPlanBase,
  ProviderServiceCreateConfig,
  ServiceCreateDescription,
  ServicePlan,
} from "@lando/sdk/schema";
import { Option, Result, Schema } from "effect";
import {
  type ProcessEntrypoint,
  type ServiceProcessIntent,
  supervisedEntrypoint,
} from "./command-supervision.ts";
import { CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE } from "./container-helper.ts";
import { CREATE_CONFIG_LABEL } from "./create-fingerprint.ts";
import type { ContainerHealthcheck } from "./create-values.ts";
import type { LifecycleDialect } from "./dialect.ts";
import { HELPER_SOURCE_LABEL } from "./labels.ts";
import { PARKED_ENTRYPOINT } from "./parking.ts";
import type { PodmanComposeKnobRealization } from "./podman/compose-knobs.ts";
import { type ServiceCreateLowering, lowerServiceCreate } from "./service-create-lowering.ts";

type Description = Omit<ServiceCreateDescription, "status" | "engineApi">;
type Completion = ServiceCreateDescription["completedAtStart"][number];
type NetworkNames = "plan" | "start";

const NANOSECONDS_PER_SECOND = 1_000_000_000;

const duration = (seconds: number, nanoseconds: number) => ({ seconds, nanoseconds });

const healthcheckView = (
  service: ServicePlan,
  lowered: ContainerHealthcheck | undefined,
): Description["healthcheck"] => {
  const planned = service.healthcheck;
  if (lowered === undefined) return { source: "image" };
  // A parked holder disables the native healthcheck whether or not the plan declares one.
  if (lowered.Test[0] === "NONE" || planned === undefined || planned.kind === "none")
    return { source: "disabled" };
  return {
    source: "plan",
    kind: planned.kind,
    interval: duration(planned.intervalSeconds, lowered.Interval ?? 0),
    timeout: duration(planned.timeoutSeconds, lowered.Timeout ?? 0),
    ...(lowered.Retries === undefined ? {} : { retries: lowered.Retries }),
    ...(planned.startPeriodSeconds === undefined || lowered.StartPeriod === undefined
      ? {}
      : { startPeriod: duration(planned.startPeriodSeconds, lowered.StartPeriod) }),
    ...(lowered.StartInterval === undefined
      ? {}
      : { startInterval: duration(lowered.StartInterval / NANOSECONDS_PER_SECOND, lowered.StartInterval) }),
  };
};

const RealizedResources = Schema.Struct({
  Memory: Schema.optionalKey(Schema.Number),
  MemoryReservation: Schema.optionalKey(Schema.Number),
  NanoCpus: Schema.optionalKey(Schema.Number),
  PidsLimit: Schema.optionalKey(Schema.Number),
  DeviceRequests: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        Driver: Schema.optionalKey(Schema.String),
        Count: Schema.Number,
        DeviceIDs: Schema.optionalKey(Schema.Array(Schema.String)),
        Capabilities: Schema.Array(Schema.Array(Schema.String)),
      }),
    ),
  ),
});

// The realizers produce exactly these shapes; extra knob fields are not part of the view.
const resourcesView = (
  knobs: PodmanComposeKnobRealization,
): Pick<Description, "resources" | "deviceRequests"> => {
  const { Memory, MemoryReservation, NanoCpus, PidsLimit, DeviceRequests } = Option.getOrElse(
    Schema.decodeUnknownOption(RealizedResources)(knobs.hostConfig),
    (): typeof RealizedResources.Type => ({}),
  );
  const resources = {
    ...(Memory === undefined ? {} : { memoryBytes: Memory }),
    ...(MemoryReservation === undefined ? {} : { memoryReservationBytes: MemoryReservation }),
    ...(NanoCpus === undefined ? {} : { nanoCpus: NanoCpus }),
    ...(PidsLimit === undefined ? {} : { pidsLimit: PidsLimit }),
  };
  return {
    ...(Object.keys(resources).length === 0 ? {} : { resources }),
    ...(DeviceRequests === undefined
      ? {}
      : {
          deviceRequests: DeviceRequests.map((request) => ({
            ...(request.Driver === undefined ? {} : { driver: request.Driver }),
            count: request.Count,
            ...(request.DeviceIDs === undefined ? {} : { deviceIds: request.DeviceIDs }),
            capabilities: request.Capabilities.flat(),
          })),
        }),
  };
};

const stopView = (stop: ServiceCreateLowering["stop"]): Description["stop"] => {
  switch (stop.enforcedBy) {
    case "lando-service-run":
      return {
        signal: stop.stop.signal.name,
        gracePeriodSeconds: stop.stop.timeoutSeconds,
        enforcedBy: stop.enforcedBy,
      };
    case "engine":
      return {
        ...(stop.signal === undefined ? {} : { signal: stop.signal }),
        ...(stop.gracePeriodSeconds === undefined ? {} : { gracePeriodSeconds: stop.gracePeriodSeconds }),
        enforcedBy: stop.enforcedBy,
      };
    default:
      return stop satisfies never;
  }
};

const processView = (
  process: ServiceProcessIntent,
): Pick<Description, "entrypointSource" | "entrypoint" | "commandSource" | "command" | "supervision"> => {
  const command =
    process.command === undefined
      ? { commandSource: "image" as const }
      : { commandSource: "plan" as const, command: [...process.command] };
  const entrypoint = process.entrypoint;
  switch (entrypoint.source) {
    case "image":
      return { ...command, entrypointSource: "image" };
    case "plan":
      return { ...command, entrypointSource: "plan", entrypoint: [...entrypoint.argv] };
    case "supervised":
      return {
        ...command,
        entrypointSource: "supervised",
        // The image's entrypoint is read and appended after `--` only when the container is created.
        entrypoint: supervisedEntrypoint(
          entrypoint.stop,
          entrypoint.wraps.source === "plan" ? entrypoint.wraps.argv : [],
        ),
        supervision: {
          helper: "lando-service-run",
          executable: CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE,
          wraps: entrypoint.wraps.source,
        },
      };
    case "parked":
      return { entrypointSource: "parked", entrypoint: [...PARKED_ENTRYPOINT], commandSource: "parked" };
    default:
      return entrypoint satisfies never;
  }
};

/** Whether the process runs from the helper directory apply binds into the container. */
const runsFromHelper = (entrypoint: ProcessEntrypoint): boolean => {
  switch (entrypoint.source) {
    case "image":
    case "plan":
      return false;
    case "supervised":
    case "parked":
      return true;
    default:
      return entrypoint satisfies never;
  }
};

const describeLowered = (
  service: ServicePlan,
  lowered: ServiceCreateLowering,
  networkNames: NetworkNames,
): Description => {
  const process = processView(lowered.process);
  const { user } = lowered;
  const ports = lowered.publications.map((publication) => ({
    containerPort: publication.port,
    protocol: publication.transport,
    bindAddress: publication.bindAddress,
    hostPort: publication.hostPort ?? ("assigned-at-start" as const),
  }));
  const completedAtStart: ReadonlyArray<Completion | false> = [
    service.artifact?.kind === "build" && "image-build",
    process.supervision?.wraps === "image" && "image-entrypoint",
    user.source === "image" && user.readAtStart && "image-user",
    lowered.environment.some(({ kind }) => kind !== "literal") && "environment-values",
    runsFromHelper(lowered.process.entrypoint) && "helper-bind",
    ports.some(({ hostPort }) => hostPort === "assigned-at-start") && "assigned-host-ports",
    service.mounts.some(
      (mount) => mount.type === "inline" || (mount.type === "bind" && mount.fileMode !== undefined),
    ) && "private-file-copies",
    networkNames === "start" && "network-names",
  ];
  // `apply` binds the helper directory into every service it creates and records its source, so the
  // request carries this label even though a description never holds the resolved helper path.
  const landoLabels = new Set([
    ...Object.keys(lowered.labels.planned),
    CREATE_CONFIG_LABEL,
    HELPER_SOURCE_LABEL,
  ]);
  return {
    name: lowered.hostname,
    hostname: lowered.hostname,
    image: service.artifact?.kind === "ref" ? { kind: "ref", ref: service.artifact.ref } : { kind: "build" },
    ...process,
    ...(user.source === "plan"
      ? { userSource: "plan" as const, user: user.user }
      : { userSource: "image" as const }),
    ...(lowered.workingDir === undefined ? {} : { workingDir: lowered.workingDir }),
    environment: lowered.environment.map(({ name, kind }) => ({ name, kind })),
    labels: { user: [...lowered.labels.user], lando: landoLabels.size - lowered.labels.user.length },
    exposedPorts: [...lowered.exposedPorts],
    ports,
    tmpfs: Object.entries(lowered.mounts.tmpfs).map(([target, options]) => ({ target, options })),
    healthcheck: healthcheckView(service, lowered.healthcheck),
    stop: stopView(lowered.stop),
    ...(lowered.init === undefined ? {} : { init: lowered.init }),
    ...resourcesView(lowered.knobs),
    networks: [...lowered.networks.createBody, ...lowered.networks.afterCreate].map(({ name, aliases }) => ({
      name,
      aliases: [...aliases],
    })),
    completedAtStart: completedAtStart.filter((fact): fact is Completion => fact !== false),
  };
};

/**
 * What `apply` would ask the engine to create for one service of an unprepared desired plan,
 * without values, or the typed reason the request cannot be lowered.
 *
 * `networkNames: "start"` marks a provider whose apply renames networks for its machine (managed
 * Windows), so the logical names shown here are not the ones the container joins.
 */
export const describeServiceCreate = (
  plan: AppPlanBase,
  service: ServicePlan,
  dialect: LifecycleDialect,
  networkNames: NetworkNames = "plan",
): ProviderServiceCreateConfig => {
  if (service.artifact === undefined)
    return {
      status: "invalid",
      field: "image",
      reason: `Service ${service.name} has no image or build to create its container from.`,
      remediation: "Set `image` or `build` for the service.",
    };
  return Result.match(lowerServiceCreate(plan, service, dialect), {
    onFailure: (error) => ({
      status: "invalid",
      field: error.field,
      reason: error.message,
      remediation: error.remediation,
    }),
    onSuccess: (lowered) => ({
      status: "described",
      engineApi: dialect.engine,
      // The fingerprint label's value digests file-mode sources, which a description never reads.
      ...describeLowered(service, lowered, networkNames),
    }),
  });
};
