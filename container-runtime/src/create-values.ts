import {
  type AppPlanBase,
  ComposeDurationSecondsField,
  type ServicePlan,
  nativeHealthcheckDurationNs,
  probeTargetError,
} from "@lando/sdk/schema";
import { Predicate, Result, Schema } from "effect";
import { ServiceLoweringError } from "./service-lowering-error.ts";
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

const healthcheckError = (
  service: Pick<ServicePlan, "name">,
  field: string,
  message: string,
  remediation: string,
) =>
  new ServiceLoweringError({ service: service.name, fragment: "healthcheck", field, message, remediation });

// Backstop for plugin-contributed probes that bypass authored-duration validation.
const healthcheckDurationNs = (
  service: Pick<ServicePlan, "name">,
  field: HealthcheckDurationField,
  seconds: number,
): Result.Result<number, ServiceLoweringError> =>
  nativeHealthcheckDurationNs(seconds).pipe(
    Result.mapError((reason) => {
      switch (reason) {
        case "out-of-range":
          return healthcheckError(
            service,
            `healthcheck.${field}`,
            `Healthcheck ${field} of ${seconds} seconds is outside the range a container engine accepts.`,
            `Set ${field} to 0 or to a smaller non-negative duration.`,
          );
        case "below-minimum":
          return healthcheckError(
            service,
            `healthcheck.${field}`,
            `Healthcheck ${field} of ${seconds} seconds is below the 1 ms container engines accept.`,
            `Set ${field} to 0 or to at least 1ms.`,
          );
        default:
          return reason satisfies never;
      }
    }),
  );

/** Native StartInterval nanoseconds from the healthcheck compose extension only. */
export const nativeStartIntervalNs = (
  service: Pick<ServicePlan, "name" | "extensions">,
): Result.Result<number | undefined, ServiceLoweringError> => {
  const compose = service.extensions.compose;
  if (!Predicate.isObject(compose)) return Result.succeed(undefined);
  const healthcheck = compose.healthcheck;
  if (!Predicate.isObject(healthcheck) || healthcheck.start_interval === undefined)
    return Result.succeed(undefined);
  const decoded = Schema.decodeUnknownResult(ComposeDurationSecondsField)(healthcheck.start_interval);
  if (Result.isFailure(decoded))
    return Result.fail(
      healthcheckError(
        service,
        "healthcheck.start_interval",
        "Healthcheck start_interval is not a duration a container engine accepts.",
        "Use a duration such as 5s, or remove start_interval.",
      ),
    );
  return healthcheckDurationNs(service, "start_interval", decoded.success);
};

/** The native create request's `Healthcheck` field. */
export interface ContainerHealthcheck {
  readonly Test: ReadonlyArray<string>;
  readonly Interval?: number;
  readonly Timeout?: number;
  readonly Retries?: number;
  readonly StartPeriod?: number;
  readonly StartInterval?: number;
}

export const containerHealthcheck = (
  healthcheck: ServicePlan["healthcheck"],
  plan: Pick<AppPlanBase, "slug" | "networking">,
  service: Pick<ServicePlan, "name" | "endpoints" | "extensions">,
): Result.Result<ContainerHealthcheck | undefined, ServiceLoweringError> =>
  Result.gen(function* () {
    if (healthcheck === undefined) return undefined;
    const unsupported = probeTargetError(healthcheck, service.name, "healthcheck");
    if (unsupported !== undefined)
      return yield* Result.fail(
        healthcheckError(service, "healthcheck.target", unsupported.message, unsupported.remediation),
      );
    const startInterval = yield* nativeStartIntervalNs(service);
    switch (healthcheck.kind) {
      case "none":
        return { Test: ["NONE"] };
      case "command":
      case "http":
      case "tcp": {
        const command = yield* compileServiceProbe(healthcheck, plan, service).pipe(
          Result.mapError((issue) =>
            healthcheckError(
              service,
              `healthcheck.${issue.field}`,
              `The healthcheck probe cannot run in the container: ${issue.message}`,
              "Correct the service's healthcheck, or disable it with healthcheck: false.",
            ),
          ),
        );
        if (command === undefined) return undefined;
        return {
          Test: ["CMD", ...command],
          Interval: yield* healthcheckDurationNs(service, "interval", healthcheck.intervalSeconds),
          Timeout: yield* healthcheckDurationNs(service, "timeout", healthcheck.timeoutSeconds),
          Retries: healthcheck.retries,
          ...(healthcheck.startPeriodSeconds === undefined
            ? {}
            : {
                StartPeriod: yield* healthcheckDurationNs(
                  service,
                  "start_period",
                  healthcheck.startPeriodSeconds,
                ),
              }),
          ...(startInterval === undefined ? {} : { StartInterval: startInterval }),
        };
      }
    }
  });
