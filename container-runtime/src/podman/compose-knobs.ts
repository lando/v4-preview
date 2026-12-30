import { ComposeServiceKnobKey, ServiceConfig, type ServicePlan } from "@lando/sdk/schema";
import { Result, Schema, SchemaIssue, Struct } from "effect";
import type { ProcessStage } from "../command-supervision.ts";
import type { EngineDialect } from "../dialect.ts";
import { extraHostEntries, realizeHostAliases } from "../host-aliases.ts";
import { preparedSeccompProfile } from "../private-file-mounts.ts";
import { ServiceLoweringError } from "../service-lowering-error.ts";

import { withoutInertExtensions } from "./compose-knobs-identity.ts";
import {
  type DeviceRequest,
  type InvalidKnob,
  type KnobResult,
  deviceMappings,
  gpuDeviceRequests,
  groupEntries,
  knobBoolean,
  logConfig,
  positiveInteger,
  reservedDeviceRequests,
  resourceControls,
  scalarTextMap,
  ulimitEntries,
  wholeSeconds,
} from "./compose-knobs-values.ts";
import { inlineSeccompProfile, namesDefaultSeccompProfile, podmanSeccompOption } from "./seccomp.ts";

/**
 * Provider-edge revalidation schema. `ServicePlan.extensions` is typed
 * `Record<string, unknown>`, so canonicalized knob values arrive here untyped.
 * The property signatures come from `ServiceConfig`, so the provider does not
 * duplicate the SDK schema. Its field transforms accept canonical output,
 * making re-decoding idempotent while rejecting values core could not produce.
 *
 * `tmpfs` is intentionally absent: planned tmpfs lives on `ServicePlan.mounts`
 * and is realized by the mount renderers, not the Compose knob registry.
 */
export const PodmanComposeKnobs = Schema.Struct(
  Struct.pick(ServiceConfig.fields, [
    "restart",
    "cap_add",
    "cap_drop",
    "privileged",
    "devices",
    "ulimits",
    "sysctls",
    "shm_size",
    "dns",
    "dns_search",
    "dns_opt",
    "extra_hosts",
    "stop_signal",
    "stop_grace_period",
    "security_opt",
    "group_add",
    "read_only",
    "platform",
    "logging",
    "gpus",
    "deploy",
  ]),
);
export type PodmanComposeKnobValues = typeof PodmanComposeKnobs.Type;

interface KnobFragment {
  readonly hostConfig?: Record<string, unknown>;
  readonly topLevel?: Record<string, unknown>;
  readonly query?: Record<string, string>;
  // Several knobs contribute device requests; they concatenate into one HostConfig.DeviceRequests.
  readonly deviceRequests?: ReadonlyArray<DeviceRequest>;
}

interface KnobTarget {
  readonly dialect: EngineDialect;
  /** Only a `prepared` service has private copies to name. */
  readonly stage: ProcessStage;
}

type KnobReader<A = unknown> = (
  knobs: PodmanComposeKnobValues,
  service: ServicePlan,
  target: KnobTarget,
) => KnobResult<A>;

interface KnobRealizer {
  readonly dialects: ReadonlyArray<EngineDialect>;
  readonly realize: KnobReader<KnobFragment>;
}

const hostConfigKnob = (
  dialects: ReadonlyArray<EngineDialect>,
  field: string,
  read: KnobReader,
): KnobRealizer => ({
  dialects,
  realize: (knobs, service, target) =>
    Result.map(read(knobs, service, target), (value) =>
      value === undefined ? {} : { hostConfig: { [field]: value } },
    ),
});

const topLevelKnob = (
  dialects: ReadonlyArray<EngineDialect>,
  field: string,
  read: KnobReader,
): KnobRealizer => ({
  dialects,
  realize: (knobs, service, target) =>
    Result.map(read(knobs, service, target), (value) =>
      value === undefined ? {} : { topLevel: { [field]: value } },
    ),
});

const queryKnob = (
  dialects: ReadonlyArray<EngineDialect>,
  parameter: string,
  read: (knobs: PodmanComposeKnobValues) => string | undefined,
): KnobRealizer => ({
  dialects,
  realize: (knobs) => {
    const value = read(knobs);
    return Result.succeed(value === undefined ? {} : { query: { [parameter]: value } });
  },
});

const hostConfigFieldsKnob = (
  dialects: ReadonlyArray<EngineDialect>,
  read: (knobs: PodmanComposeKnobValues) => KnobResult<Record<string, unknown> | undefined>,
): KnobRealizer => ({
  dialects,
  realize: (knobs) =>
    Result.map(read(knobs), (hostConfig) => (hostConfig === undefined ? {} : { hostConfig })),
});

const deviceRequestKnob = (
  dialects: ReadonlyArray<EngineDialect>,
  read: (knobs: PodmanComposeKnobValues) => KnobResult<ReadonlyArray<DeviceRequest> | undefined>,
): KnobRealizer => ({
  dialects,
  realize: (knobs) =>
    Result.map(read(knobs), (deviceRequests) => (deviceRequests === undefined ? {} : { deviceRequests })),
});

/**
 * GPU device requests are Docker-only. Podman's compat create honors
 * `HostConfig.DeviceRequests` only for `Driver: "cdi"` plus `DeviceIDs` and
 * ignores count, capabilities, and options, so libpod does not declare them.
 */
const PODMAN_COMPOSE_KNOB_REGISTRY = {
  restart: hostConfigKnob(["libpod", "docker"], "RestartPolicy", ({ restart }) =>
    Result.succeed(restart === undefined ? undefined : { Name: restart }),
  ),
  cap_add: hostConfigKnob(["libpod", "docker"], "CapAdd", ({ cap_add }) => Result.succeed(cap_add)),
  cap_drop: hostConfigKnob(["libpod", "docker"], "CapDrop", ({ cap_drop }) => Result.succeed(cap_drop)),
  privileged: hostConfigKnob(["libpod", "docker"], "Privileged", ({ privileged }) =>
    knobBoolean("privileged", privileged),
  ),
  devices: hostConfigKnob(["libpod", "docker"], "Devices", ({ devices }) =>
    Result.succeed(deviceMappings(devices)),
  ),
  ulimits: hostConfigKnob(["libpod", "docker"], "Ulimits", ({ ulimits }) => ulimitEntries(ulimits)),
  sysctls: hostConfigKnob(["libpod", "docker"], "Sysctls", ({ sysctls }) =>
    Result.succeed(scalarTextMap(sysctls)),
  ),
  shm_size: hostConfigKnob(["libpod", "docker"], "ShmSize", ({ shm_size }) =>
    positiveInteger("shm_size", shm_size),
  ),
  dns: hostConfigKnob(["libpod", "docker"], "Dns", ({ dns }) => Result.succeed(dns)),
  dns_search: hostConfigKnob(["libpod", "docker"], "DnsSearch", ({ dns_search }) =>
    Result.succeed(dns_search),
  ),
  dns_opt: hostConfigKnob(["libpod", "docker"], "DnsOptions", ({ dns_opt }) => Result.succeed(dns_opt)),
  extra_hosts: hostConfigKnob(["libpod", "docker"], "ExtraHosts", ({ extra_hosts }, service) =>
    Result.succeed(extraHostEntries(realizeHostAliases(service.hostAliases, extra_hosts))),
  ),
  stop_signal: topLevelKnob(["libpod", "docker"], "StopSignal", ({ stop_signal }) =>
    Result.succeed(stop_signal),
  ),
  stop_grace_period: topLevelKnob(["libpod", "docker"], "StopTimeout", ({ stop_grace_period }) =>
    wholeSeconds("stop_grace_period", stop_grace_period),
  ),
  security_opt: hostConfigKnob(
    ["libpod", "docker"],
    "SecurityOpt",
    ({ security_opt }, service, { dialect, stage }) =>
      Result.succeed(
        dialect === "docker"
          ? security_opt
          : security_opt?.flatMap((option) => {
              if (namesDefaultSeccompProfile(option)) return [];
              const profile = stage === "prepared" ? inlineSeccompProfile(option) : undefined;
              return profile === undefined
                ? option
                : podmanSeccompOption(preparedSeccompProfile(service, profile));
            }),
      ),
  ),
  group_add: hostConfigKnob(["libpod", "docker"], "GroupAdd", ({ group_add }) =>
    Result.succeed(groupEntries(group_add)),
  ),
  read_only: hostConfigKnob(["libpod", "docker"], "ReadonlyRootfs", ({ read_only }) =>
    knobBoolean("read_only", read_only),
  ),
  platform: queryKnob(["libpod", "docker"], "platform", ({ platform }) => platform),
  logging: hostConfigKnob(["libpod", "docker"], "LogConfig", ({ logging }) => logConfig(logging)),
  gpus: deviceRequestKnob(["docker"], ({ gpus }) => gpuDeviceRequests(gpus)),
  "deploy.resources": hostConfigFieldsKnob(["libpod", "docker"], ({ deploy }) =>
    resourceControls(deploy?.resources),
  ),
  "deploy.resources.reservations.devices": deviceRequestKnob(["docker"], ({ deploy }) =>
    reservedDeviceRequests(deploy?.resources?.reservations?.devices),
  ),
} satisfies Partial<Record<ComposeServiceKnobKey, KnobRealizer>>;

// Published knob order is deterministic; membership and dialect support belong to the realizers.
type PodmanKnobKey = keyof typeof PODMAN_COMPOSE_KNOB_REGISTRY;
const PODMAN_KNOB_KEYS: ReadonlyArray<PodmanKnobKey> = ComposeServiceKnobKey.literals.filter(
  (key): key is PodmanKnobKey => Object.hasOwn(PODMAN_COMPOSE_KNOB_REGISTRY, key),
);

/** Capabilities come from the realizers, never a provider-maintained allowlist. */
export const composeKnobsForDialect = (dialect: EngineDialect): ReadonlyArray<ComposeServiceKnobKey> =>
  PODMAN_KNOB_KEYS.filter((key) => PODMAN_COMPOSE_KNOB_REGISTRY[key].dialects.includes(dialect));

export interface PodmanComposeKnobRealization {
  readonly hostConfig: Record<string, unknown> & { readonly Sysctls?: Readonly<Record<string, string>> };
  readonly topLevel: Record<string, unknown>;
  readonly query: Record<string, string>;
}

const decodeComposeKnobs = Schema.decodeUnknownResult(PodmanComposeKnobs);

const knobLoweringError = (service: ServicePlan, invalid: InvalidKnob): ServiceLoweringError => {
  const { knob, knobs } = invalid.details;
  const field =
    typeof knob === "string"
      ? knob
      : Array.isArray(knobs) && typeof knobs[0] === "string"
        ? knobs[0]
        : "compose";
  return new ServiceLoweringError({
    service: service.name,
    fragment: "compose",
    field,
    message: invalid.message,
    remediation: `Correct \`${field}\` in the service's Compose configuration, or remove it.`,
    details: invalid.details,
  });
};

const serviceKnobValues = (service: ServicePlan): KnobResult<PodmanComposeKnobValues> => {
  const compose = service.extensions.compose;
  if (compose === undefined) return Result.succeed({});

  const decoded = decodeComposeKnobs(compose);
  if (Result.isSuccess(decoded)) return Result.succeed(decoded.success);

  const issues = SchemaIssue.makeFormatterStandardSchemaV1()(decoded.failure.issue).issues;
  const knobs = Array.from(new Set(issues.map((issue) => String(issue.path?.[0] ?? "compose"))));
  const names = knobs.map((knob) => `\`${knob}\``).join(", ");
  return Result.fail({
    message: `Compose runtime knob${knobs.length === 1 ? "" : "s"} ${names} could not be realized.`,
    details: { knobs, issues },
  });
};

const KNOB_TYPE_AST = Schema.toType(PodmanComposeKnobs).ast;

/**
 * Provider-neutral knob intent as container identity, independent of the engine dialect that
 * later realizes it: inert `x-*` extension metadata does not participate. `omit` drops a
 * knob another identity term owns, so two spellings of one intent cannot drift.
 */
export const composeKnobIdentity = (
  service: ServicePlan,
  omit: ReadonlyArray<keyof PodmanComposeKnobValues> = [],
): Result.Result<unknown, ServiceLoweringError> =>
  serviceKnobValues(service).pipe(
    Result.map((values) => withoutInertExtensions(KNOB_TYPE_AST, Struct.omit(values, omit))),
    Result.mapError((invalid) => knobLoweringError(service, invalid)),
  );

type ComposeStopKnob = "stop_signal" | "stop_grace_period";

interface ComposeStopKnobRead {
  /** Authored `stop_signal` as written; canonicalization belongs to its consumer. */
  readonly signal?: string;
  /** Authored `stop_grace_period` in whole seconds. */
  readonly timeoutSeconds?: number;
  /** The stop knob that could not be read. */
  readonly invalid?: { readonly knob: ComposeStopKnob; readonly message: string };
}

const decodeComposeStopKnobs = Schema.decodeUnknownResult(
  Schema.Struct(Struct.pick(ServiceConfig.fields, ["stop_signal", "stop_grace_period"])),
);

/**
 * The helper's stop contract, read with the create path's decoder and truncation. Only the
 * stop knobs are decoded, so an invalid unrelated knob cannot hide an authored stop setting.
 */
export const readComposeStopKnobs = (service: Pick<ServicePlan, "extensions">): ComposeStopKnobRead => {
  const compose = service.extensions.compose;
  if (compose === undefined) return {};
  const decoded = decodeComposeStopKnobs(compose);
  const invalid = (knob: ComposeStopKnob) => ({
    invalid: { knob, message: `Compose runtime knob \`${knob}\` could not be realized.` },
  });
  if (Result.isFailure(decoded)) {
    const issues = SchemaIssue.makeFormatterStandardSchemaV1()(decoded.failure.issue).issues;
    return invalid(
      issues.every((issue) => issue.path?.[0] === "stop_grace_period") ? "stop_grace_period" : "stop_signal",
    );
  }
  const { stop_signal: signal, stop_grace_period: grace } = decoded.success;
  const timeoutSeconds = wholeSeconds("stop_grace_period", grace);
  if (Result.isFailure(timeoutSeconds)) return invalid("stop_grace_period");
  return {
    ...(signal === undefined ? {} : { signal }),
    ...(timeoutSeconds.success === undefined ? {} : { timeoutSeconds: timeoutSeconds.success }),
  };
};

/** `omit` names knobs another create field replaces; they are not realized. */
export const realizePodmanComposeKnobs = (
  service: ServicePlan,
  target: KnobTarget,
  omit: ReadonlyArray<keyof PodmanComposeKnobValues> = [],
): Result.Result<PodmanComposeKnobRealization, ServiceLoweringError> =>
  Result.gen(function* () {
    const knobs = yield* serviceKnobValues(service);
    const omitted: ReadonlySet<string> = new Set(omit);
    const fragments = yield* Result.all(
      PODMAN_KNOB_KEYS.filter(
        (key) => !omitted.has(key) && PODMAN_COMPOSE_KNOB_REGISTRY[key].dialects.includes(target.dialect),
      ).map((key) => PODMAN_COMPOSE_KNOB_REGISTRY[key].realize(knobs, service, target)),
    );
    const hostConfig: Record<string, unknown> = {};
    const topLevel: Record<string, unknown> = {};
    const query: Record<string, string> = {};
    const deviceRequests: Array<DeviceRequest> = [];
    for (const fragment of fragments) {
      Object.assign(hostConfig, fragment.hostConfig);
      Object.assign(topLevel, fragment.topLevel);
      Object.assign(query, fragment.query);
      deviceRequests.push(...(fragment.deviceRequests ?? []));
    }
    if (deviceRequests.length > 0) hostConfig.DeviceRequests = deviceRequests;
    return { hostConfig, topLevel, query };
  }).pipe(Result.mapError((invalid) => knobLoweringError(service, invalid)));
