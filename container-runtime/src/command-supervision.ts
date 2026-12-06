import { canonicalJson } from "@lando/sdk/digest";
import type { ServicePlan } from "@lando/sdk/schema";

import { CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE, CONTAINER_HELPER_TARGET } from "./container-helper.ts";
import { ContainerPlanError } from "./container-plan-error.ts";
import { normalizeCommand, normalizeEntrypoint } from "./create-values.ts";
import { readComposeStopKnobs } from "./podman/compose-knobs.ts";
import { type CanonicalStopSignal, parseStopSignal } from "./stop-signal.ts";

export const COMMAND_SUPERVISION_EXTENSION_KEY = "@lando/core/command-supervision";
export const COMMAND_SUPERVISION_MODE = "service-run";
const DEFAULT_STOP_SIGNAL = "SIGTERM";
const DEFAULT_STOP_TIMEOUT_SECONDS = 10;
// floor(MaxInt64 / 1s), in Go's nanosecond Duration.
const COMMAND_SUPERVISION_MAX_TIMEOUT_SECONDS = 9_223_372_036;

export type ServiceSupervisionMode = typeof COMMAND_SUPERVISION_MODE;

/** Strict reader: absent or any other value means the service is unsupervised. */
export const commandSupervisionMode = (
  service: Pick<ServicePlan, "extensions">,
): ServiceSupervisionMode | undefined =>
  service.extensions[COMMAND_SUPERVISION_EXTENSION_KEY] === COMMAND_SUPERVISION_MODE
    ? COMMAND_SUPERVISION_MODE
    : undefined;

export const usesCommandSupervision = (service: Pick<ServicePlan, "extensions" | "mounts">): boolean =>
  commandSupervisionMode(service) !== undefined &&
  service.mounts.some(
    (mount) =>
      mount.type === "bind" && mount.origin === "integration" && mount.target === CONTAINER_HELPER_TARGET,
  );

export interface CommandSupervisionStop {
  /** Decimal for `service-run --stop-signal`. */
  readonly signal: CanonicalStopSignal;
  /** Whole seconds for `service-run --stop-timeout` and the create `StopTimeout`. */
  readonly timeoutSeconds: number;
}

export interface CommandSupervisionStopIssue {
  /** Authored field the author has to correct. */
  readonly field: "stop_signal" | "stop_grace_period";
  readonly message: string;
  readonly remediation: string;
}

const resolveCommandSupervisionStop = (
  service: Pick<ServicePlan, "name" | "extensions">,
): CommandSupervisionStop | CommandSupervisionStopIssue => {
  const read = readComposeStopKnobs(service);
  if (read.invalid !== undefined) {
    return {
      field: read.invalid.knob,
      message: read.invalid.message,
      remediation:
        read.invalid.knob === "stop_signal"
          ? "Use a signal name such as SIGTERM, or remove the key to use SIGTERM."
          : "Use a non-negative number of seconds, or remove the key to use ten seconds.",
    };
  }
  const authored = read.signal ?? DEFAULT_STOP_SIGNAL;
  const signal = parseStopSignal(authored);
  if (signal === undefined) {
    return {
      field: "stop_signal",
      message: `Lando cannot deliver ${authored} to a supervised service as its stop signal.`,
      remediation: "Use a signal name such as SIGTERM or SIGUSR1, or remove the key to use SIGTERM.",
    };
  }
  const timeoutSeconds = read.timeoutSeconds ?? DEFAULT_STOP_TIMEOUT_SECONDS;
  if (timeoutSeconds > COMMAND_SUPERVISION_MAX_TIMEOUT_SECONDS) {
    return {
      field: "stop_grace_period",
      message: `A stop grace period longer than ${COMMAND_SUPERVISION_MAX_TIMEOUT_SECONDS} seconds is not supported for a supervised service.`,
      remediation: `Use ${COMMAND_SUPERVISION_MAX_TIMEOUT_SECONDS} seconds or fewer.`,
    };
  }
  return { signal, timeoutSeconds };
};

export const commandSupervisionStopIssue = (
  service: Pick<ServicePlan, "name" | "extensions">,
): CommandSupervisionStopIssue | undefined => {
  const stop = resolveCommandSupervisionStop(service);
  return "field" in stop ? stop : undefined;
};

export const commandSupervisionStop = (
  service: Pick<ServicePlan, "name" | "extensions">,
): CommandSupervisionStop => {
  const stop = resolveCommandSupervisionStop(service);
  if ("field" in stop) {
    throw new ContainerPlanError(stop.message, { service: service.name, knob: stop.field });
  }
  return stop;
};

export interface ServiceProcessLowering {
  readonly entrypoint: ReadonlyArray<string> | undefined;
  readonly cmd: ReadonlyArray<string> | undefined;
  readonly stop?: CommandSupervisionStop;
}

// The engine appends Cmd to Entrypoint, leaving the original argv after `--`.
export const serviceProcessLowering = (
  service: Pick<ServicePlan, "name" | "mounts" | "extensions" | "command" | "entrypoint">,
  imageEntrypoint: ReadonlyArray<string> | null | undefined,
): ServiceProcessLowering => {
  const cmd = normalizeCommand(service.command);
  const entrypoint = normalizeEntrypoint(service.entrypoint);
  if (!usesCommandSupervision(service)) return { entrypoint, cmd };
  const stop = commandSupervisionStop(service);
  // An authored empty entrypoint stays empty; only a plan that sets none
  // inherits the image's.
  const inherited = entrypoint ?? normalizeEntrypoint(imageEntrypoint ?? undefined) ?? [];
  return {
    entrypoint: [
      CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE,
      COMMAND_SUPERVISION_MODE,
      "--stop-signal",
      String(stop.signal.number),
      "--stop-timeout",
      String(stop.timeoutSeconds),
      "--",
      ...inherited,
    ],
    cmd,
    stop,
  };
};

// Image identity already covers the inherited entrypoint; helper updates do not recreate containers.
export const serviceSupervisionIdentity = (
  service: Pick<ServicePlan, "name" | "mounts" | "extensions">,
):
  | { readonly mode: ServiceSupervisionMode; readonly stopSignal: string; readonly stopTimeout: number }
  | undefined => {
  if (!usesCommandSupervision(service)) return undefined;
  const stop = commandSupervisionStop(service);
  return { mode: COMMAND_SUPERVISION_MODE, stopSignal: stop.signal.name, stopTimeout: stop.timeoutSeconds };
};

export const sameServiceCommand = (
  left: ServicePlan["command"] | undefined,
  right: ServicePlan["command"] | undefined,
): boolean =>
  canonicalJson(normalizeCommand(left) ?? null) === canonicalJson(normalizeCommand(right) ?? null);
