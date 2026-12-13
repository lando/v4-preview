import { canonicalJson } from "@lando/sdk/digest";
import type { ServicePlan } from "@lando/sdk/schema";
import { Result } from "effect";

import { CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE, hasContainerHelperBind } from "./container-helper.ts";
import { normalizeCommand, normalizeEntrypoint } from "./create-values.ts";
import { PARKED_ENTRYPOINT, PARKED_PROCESS_KNOBS, parkedProcessIntent } from "./parking.ts";
import { type PodmanComposeKnobValues, readComposeStopKnobs } from "./podman/compose-knobs.ts";
import { ServiceLoweringError } from "./service-lowering-error.ts";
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
  commandSupervisionMode(service) !== undefined && hasContainerHelperBind(service.mounts);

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
): Result.Result<CommandSupervisionStop, ServiceLoweringError> => {
  const stop = resolveCommandSupervisionStop(service);
  return "field" in stop
    ? Result.fail(
        new ServiceLoweringError({
          service: service.name,
          fragment: "supervision",
          field: stop.field,
          message: stop.message,
          remediation: stop.remediation,
        }),
      )
    : Result.succeed(stop);
};

export type ProcessEntrypoint =
  | { readonly source: "image" }
  | { readonly source: "plan"; readonly argv: ReadonlyArray<string> }
  | {
      readonly source: "supervised";
      readonly stop: CommandSupervisionStop;
      readonly wraps:
        | { readonly source: "image" }
        | { readonly source: "plan"; readonly argv: ReadonlyArray<string> };
    }
  /** Lando's holder runs in place of every planned and image process setting. */
  | { readonly source: "parked" };

export interface ServiceProcessIntent {
  readonly entrypoint: ProcessEntrypoint;
  /** Empty for a parked holder, which runs with no arguments. */
  readonly command: ReadonlyArray<string> | undefined;
}

/** Before apply adds the helper bind, the marker or the parked flag alone decides the process. */
export type ProcessStage = "planned" | "prepared";

export const serviceProcessIntent = (
  service: Pick<ServicePlan, "name" | "mounts" | "extensions" | "command" | "entrypoint" | "parked">,
  stage: ProcessStage,
): Result.Result<ServiceProcessIntent, ServiceLoweringError> => {
  if (service.parked === true) return parkedProcessIntent(service, stage);
  const command = normalizeCommand(service.command);
  const authored = normalizeEntrypoint(service.entrypoint);
  const supervised =
    stage === "planned" ? commandSupervisionMode(service) !== undefined : usesCommandSupervision(service);
  if (!supervised)
    return Result.succeed({
      command,
      entrypoint: authored === undefined ? { source: "image" } : { source: "plan", argv: authored },
    });
  return Result.map(commandSupervisionStop(service), (stop) => ({
    command,
    entrypoint: {
      source: "supervised",
      stop,
      // An authored empty entrypoint stays empty; only a plan that sets none inherits the image's.
      wraps: authored === undefined ? { source: "image" } : { source: "plan", argv: authored },
    },
  }));
};

/** The supervisor's entrypoint: `service-run` with the stop contract, then the wrapped argv after `--`. */
export const supervisedEntrypoint = (
  stop: CommandSupervisionStop,
  wrapped: ReadonlyArray<string>,
): Array<string> => [
  CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE,
  COMMAND_SUPERVISION_MODE,
  "--stop-signal",
  String(stop.signal.number),
  "--stop-timeout",
  String(stop.timeoutSeconds),
  "--",
  ...wrapped,
];

export interface ServiceProcessLowering {
  readonly entrypoint: ReadonlyArray<string> | undefined;
  readonly cmd: ReadonlyArray<string> | undefined;
  readonly stop?: CommandSupervisionStop;
}

/** The create request's argv, given the image's own ENTRYPOINT when a supervised service wraps it. */
export const materializeServiceProcess = (
  intent: ServiceProcessIntent,
  imageEntrypoint: ReadonlyArray<string> | null | undefined,
): ServiceProcessLowering => {
  const cmd = intent.command === undefined ? undefined : [...intent.command];
  const entrypoint = intent.entrypoint;
  switch (entrypoint.source) {
    case "image":
      return { entrypoint: undefined, cmd };
    case "plan":
      return { entrypoint: [...entrypoint.argv], cmd };
    case "supervised":
      return {
        // The engine appends Cmd to Entrypoint, leaving the original argv after `--`.
        entrypoint: supervisedEntrypoint(
          entrypoint.stop,
          entrypoint.wraps.source === "plan"
            ? entrypoint.wraps.argv
            : (normalizeEntrypoint(imageEntrypoint ?? undefined) ?? []),
        ),
        cmd,
        stop: entrypoint.stop,
      };
    case "parked":
      return { entrypoint: [...PARKED_ENTRYPOINT], cmd };
    default:
      return entrypoint satisfies never;
  }
};

/** Compose knobs the process contract owns, so their authored spelling is not create identity. */
export const processOwnedKnobs = (
  intent: ServiceProcessIntent,
): ReadonlyArray<keyof PodmanComposeKnobValues> => {
  switch (intent.entrypoint.source) {
    case "image":
    case "plan":
      return [];
    case "supervised":
      return ["stop_signal", "stop_grace_period"];
    case "parked":
      return PARKED_PROCESS_KNOBS;
    default:
      return intent.entrypoint satisfies never;
  }
};

const supervisionIdentity = (stop: CommandSupervisionStop) => ({
  mode: COMMAND_SUPERVISION_MODE,
  stopSignal: stop.signal.name,
  stopTimeout: stop.timeoutSeconds,
});

/**
 * The process as create identity. Image identity already covers an inherited entrypoint and
 * helper updates do not recreate containers; only a parked holder carries the `parked` term, so
 * no other container's identity moves.
 */
export const serviceProcessIdentity = ({ command, entrypoint }: ServiceProcessIntent) => {
  switch (entrypoint.source) {
    case "image":
      return { command, entrypoint: undefined, supervision: undefined };
    case "plan":
      return { command, entrypoint: entrypoint.argv, supervision: undefined };
    case "supervised":
      return {
        command,
        entrypoint: entrypoint.wraps.source === "plan" ? entrypoint.wraps.argv : undefined,
        supervision: supervisionIdentity(entrypoint.stop),
      };
    case "parked":
      return { parked: true as const };
    default:
      return entrypoint satisfies never;
  }
};

/** The supervision term of a prepared service's process identity. */
export const serviceSupervisionIdentity = (
  service: Pick<ServicePlan, "name" | "mounts" | "extensions" | "command" | "entrypoint" | "parked">,
) =>
  Result.map(serviceProcessIntent(service, "prepared"), ({ entrypoint }) =>
    entrypoint.source === "supervised" ? supervisionIdentity(entrypoint.stop) : undefined,
  );

export const sameServiceCommand = (
  left: ServicePlan["command"] | undefined,
  right: ServicePlan["command"] | undefined,
): boolean =>
  canonicalJson(normalizeCommand(left) ?? null) === canonicalJson(normalizeCommand(right) ?? null);
