import { EnvironmentValueResolutionError, PlanReplanRequiredError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type EnvironmentValue,
  type ServicePlan,
  isAssignableEnvironmentName,
} from "@lando/sdk/schema";

export type CreateEnvironmentKind = "literal" | "secret" | "secret-text" | "route" | "extends-image";

export const environmentKind = (value: EnvironmentValue): CreateEnvironmentKind => {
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

/** Observation is intentionally broader than permission to create containers. */
export const requireCurrentCreationPlan = (plan: AppPlanBase): void => {
  if (plan.valueModel !== 1) {
    throw new PlanReplanRequiredError({
      providerId: plan.provider,
      operation: "bringUp.create",
      app: plan.id,
      message: "Container creation requires a freshly planned value model.",
      remediation: "Replan the app with `lando start` before creating or replacing containers.",
    });
  }
};

export const requireAssignableEnvironmentNames = (
  plan: AppPlanBase,
  service: ServicePlan,
  environment: Readonly<Record<string, unknown>> = service.environment,
): void => {
  if (Object.keys(environment).every(isAssignableEnvironmentName)) return;
  throw new PlanReplanRequiredError({
    providerId: plan.provider,
    operation: "bringUp.create",
    app: plan.id,
    message: `Service ${service.name} has an environment variable name containing "=", which the container would read as a different name.`,
    remediation: "Replan the app with `lando start`, which reports the variable to rename.",
  });
};

/** No callback means literals only, never implicit descriptor coercion. */
export const literalServiceEnvironment = (service: ServicePlan): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(service.environment).map(([variable, value]) => {
      if (typeof value !== "string") {
        throw new EnvironmentValueResolutionError({
          variable,
          reason: "unresolved-binding",
          message: `Service ${service.name} environment variable ${variable} requires binding resolution.`,
          remediation: "Provide the service environment resolver before creating this service.",
        });
      }
      return [variable, value];
    }),
  );
