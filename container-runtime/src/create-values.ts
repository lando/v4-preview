import {
  type AppPlan,
  ComposeDurationSecondsField,
  ServiceName,
  type ServicePlan,
  nativeHealthcheckDurationNs,
  probeTargetError,
} from "@lando/sdk/schema";
import { Predicate, Result, Schema } from "effect";
import { ContainerPlanError } from "./container-plan-error.ts";
import { compileServiceProbe } from "./service-probe.ts";

export const normalizeCommand = (
  command: ReadonlyArray<string> | string | undefined,
): Array<string> | undefined => {
  if (command === undefined) return undefined;
  if (typeof command === "string") return ["sh", "-c", command];
  return [...command];
};

export const normalizeEntrypoint = (
  entrypoint: ReadonlyArray<string> | string | undefined,
): Array<string> | undefined => {
  if (entrypoint === undefined) return undefined;
  if (typeof entrypoint === "string") return [entrypoint];
  return [...entrypoint];
};

type HealthcheckDurationField = "interval" | "timeout" | "start_period" | "start_interval";

/**
 * Integer nanoseconds for a native healthcheck duration. Planning reports authored durations an
 * engine cannot take; this refuses any that reach lowering anyway, such as plugin-contributed probes.
 */
const healthcheckDurationNs = (field: HealthcheckDurationField, seconds: number): number => {
  const nanoseconds = nativeHealthcheckDurationNs(seconds);
  if (Result.isSuccess(nanoseconds)) return nanoseconds.success;
  switch (nanoseconds.failure) {
    case "out-of-range":
      throw new ContainerPlanError(
        `Healthcheck ${field} of ${seconds} seconds is outside the range a container engine accepts.`,
        { field, seconds },
      );
    case "below-minimum":
      throw new ContainerPlanError(
        `Healthcheck ${field} of ${seconds} seconds is below the 1 ms container engines accept; use 0 or at least 1ms.`,
        { field, seconds },
      );
    default:
      return nanoseconds.failure satisfies never;
  }
};

/** Native StartInterval nanoseconds from the healthcheck compose extension only. */
export const nativeStartIntervalNs = (service?: Pick<ServicePlan, "extensions">): number | undefined => {
  const compose = service?.extensions.compose;
  if (!Predicate.isObject(compose)) return undefined;
  const healthcheck = compose.healthcheck;
  if (!Predicate.isObject(healthcheck) || healthcheck.start_interval === undefined) return undefined;
  const decoded = Schema.decodeUnknownResult(ComposeDurationSecondsField)(healthcheck.start_interval);
  if (Result.isFailure(decoded))
    throw new ContainerPlanError("Healthcheck start_interval is not a duration a container engine accepts.", {
      field: "start_interval",
      value: healthcheck.start_interval,
    });
  return healthcheckDurationNs("start_interval", decoded.success);
};

export const containerHealthcheck = (
  healthcheck: ServicePlan["healthcheck"],
  plan?: Pick<AppPlan, "slug" | "networking">,
  service?: Pick<ServicePlan, "name" | "endpoints" | "extensions">,
) => {
  if (healthcheck === undefined) return undefined;
  const invalid = probeTargetError(healthcheck, service?.name ?? ServiceName.make("unknown"), "healthcheck");
  if (invalid !== undefined) throw invalid;
  const startInterval = nativeStartIntervalNs(service);
  switch (healthcheck.kind) {
    case "none":
      return { Test: ["NONE"] };
    case "command":
    case "http":
    case "tcp": {
      const command = compileServiceProbe(healthcheck, plan, service);
      if (command === undefined) return undefined;
      return {
        Test: ["CMD", ...command],
        Interval: healthcheckDurationNs("interval", healthcheck.intervalSeconds),
        Timeout: healthcheckDurationNs("timeout", healthcheck.timeoutSeconds),
        Retries: healthcheck.retries,
        ...(healthcheck.startPeriodSeconds === undefined
          ? {}
          : { StartPeriod: healthcheckDurationNs("start_period", healthcheck.startPeriodSeconds) }),
        ...(startInterval === undefined ? {} : { StartInterval: startInterval }),
      };
    }
  }
};
