import { failureOutcomeFromCause, mapDefectCause, raceJoined } from "@lando/sdk/command-result";
import {
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  HealthcheckTargetUnsupportedError,
  ProviderConfigError,
} from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type HealthcheckPlan,
  type ServiceName,
  effectiveReadiness,
  probeTargetError,
} from "@lando/sdk/schema";
import type { ApplyOptions } from "@lando/sdk/services";
import { type Cause, Effect, Result } from "effect";
import { compileServiceProbe } from "./service-probe.ts";

export const isReadinessRefusal = (
  error: unknown,
): error is ExecutionPolicyError | ExecutionSessionClosedError =>
  error instanceof ExecutionPolicyError || error instanceof ExecutionSessionClosedError;

// A release crash can turn a typed refusal into a Die alongside a real defect.
// Preserve only the SDK-elected refusal when masking probe output.
export const maskProbeDefects = <E>(cause: Cause.Cause<E>, message: string) => {
  const primary = failureOutcomeFromCause(cause);
  return mapDefectCause(cause, (defect, role) =>
    role === undefined &&
    primary.kind === "typed" &&
    primary.source === "elected" &&
    primary.error === defect &&
    isReadinessRefusal(defect)
      ? defect
      : message,
  );
};

export const unsupportedHealthcheckTarget = (
  service: ServiceName,
  probe: Pick<HealthcheckPlan, "executionTarget">,
  probeRole: "healthcheck" | "readiness" = "readiness",
) =>
  new HealthcheckTargetUnsupportedError({
    service: String(service),
    target: probe.executionTarget ?? "service",
    probeRole,
    message: "Host readiness requires an engine-owned attempt delegate.",
    remediation:
      "Apply this plan through the engine with host readiness runners, or use a service readiness probe.",
  });

export const validateHealthcheckExecution = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  executeReadinessAttempt?: ApplyOptions["executeReadinessAttempt"],
) {
  for (const service of Object.values(plan.services)) {
    for (const dependency of service.dependsOn) {
      if (dependency.condition !== "service_healthy") continue;
      const target = plan.services[dependency.service];
      if (target === undefined) continue;
      const probe = effectiveReadiness(target);
      if (probe === undefined || probe.kind === "none")
        return yield* Effect.fail(
          new ProviderConfigError({
            providerId: String(plan.provider),
            operation: "readiness.preflight",
            message: `Service ${service.name} requires readiness from ${target.name}, but that policy is disabled or unavailable.`,
            remediation:
              "Configure an enabled readiness probe or change the dependency to service_started. Optional dependencies still require a satisfiable healthy gate.",
          }),
        );
    }
    for (const role of ["healthcheck", "readiness"] as const) {
      if (role === "healthcheck" && service.parked === true) continue;
      const probe = service[role];
      if (probe === undefined) continue;
      const invalid = probeTargetError(probe, service.name, role);
      if (invalid !== undefined) return yield* Effect.fail(invalid);
      if (probe.kind !== "none" && probe.executionTarget === "host" && executeReadinessAttempt === undefined)
        return yield* Effect.fail(unsupportedHealthcheckTarget(service.name, probe, role));
      if (probe.executionTarget === "host") continue;
      const compiled = compileServiceProbe(probe, plan, service);
      if (Result.isFailure(compiled))
        return yield* new ProviderConfigError({
          providerId: String(plan.provider),
          operation: "readiness.preflight",
          message: `Service ${service.name} has an invalid ${role} probe.`,
          remediation: compiled.failure.message,
        });
    }
  }
});

export const interruptOnAbort = <A, E, R>(effect: Effect.Effect<A, E, R>, signal?: AbortSignal) => {
  if (signal === undefined) return effect;
  if (signal.aborted) return Effect.interrupt;
  return raceJoined(
    effect,
    // The listener only waits, so it stays cancellable when the caller is uninterruptible.
    Effect.interruptible(
      Effect.callback<never>((resume) => {
        const abort = () => resume(Effect.interrupt);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        return Effect.sync(() => signal.removeEventListener("abort", abort));
      }),
    ),
  );
};
