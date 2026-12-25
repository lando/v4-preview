import { mapFailures } from "@lando/sdk/command-result";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  ConfigLintRule,
  CurrentExecutableAppPlan,
  type RoutePlan,
  ServicePlan,
  type ValidationIssue,
  routeHostnameUrlProblem,
  validationIssuesFromCause,
} from "@lando/sdk/schema";
import { Effect, Predicate, Result, Schema } from "effect";
import { httpsAlternative, httpsRouteCoverageGap } from "./route-coverage.ts";

export const encodeServicePlan = (appRoot: string, name: string, plan: ServicePlan) =>
  Schema.encodeEffect(ServicePlan)(plan).pipe(
    mapFailures((cause) => {
      const issues = validationIssuesFromCause(cause).map((issue) => ({
        ...issue,
        path: ["services", name, ...issue.path],
      }));
      return new LandofileValidationError({
        message: `Planned service ${name} is invalid (${issues.length} ${issues.length === 1 ? "issue" : "issues"}).`,
        remediation: "Correct the reported plan fields or the plugin that produced them.",
        file: appRoot,
        issues,
      });
    }),
  );

// Coverage is planning policy, not plan shape: applied state written before it must stay readable.
const uncoverableHttpsRouteIssues = (routes: ReadonlyArray<RoutePlan>): ReadonlyArray<ValidationIssue> =>
  routes.flatMap((route, index) => {
    const gap = httpsRouteCoverageGap(route.hostname, route.scheme);
    return gap === undefined
      ? []
      : [
          {
            rule: ConfigLintRule.LandofileRoute,
            path: ["routes", index, "hostname"],
            message: `${gap.message} Service ${route.service} would receive it.`,
            suggestion: `${httpsAlternative(gap)}, or set scheme: http. If the Landofile does not declare this route, update the plugin or feature that generates it.`,
          },
        ];
  });

const invalidBackendTlsIssues = (routes: ReadonlyArray<RoutePlan>): ReadonlyArray<ValidationIssue> =>
  routes.flatMap((route, index) =>
    route.backend.tls === undefined || route.backend.protocol === "https"
      ? []
      : [
          {
            rule: ConfigLintRule.LandofileRoute,
            path: ["routes", index, "backend", "tls"],
            message: `Route for service ${route.service} with hostname ${route.hostname} carries verified backend TLS intent on a plain ${route.backend.protocol} backend.`,
            suggestion:
              "Bind the route to an HTTPS listener, or remove the TLS intent. Verified backend TLS needs a backend that speaks HTTPS.",
          },
        ],
  );

const unroutableHostnameIssues = (routes: ReadonlyArray<RoutePlan>): ReadonlyArray<ValidationIssue> =>
  routes.flatMap((route, index) => {
    const problem = routeHostnameUrlProblem(route.hostname);
    return problem === undefined
      ? []
      : [
          {
            rule: ConfigLintRule.LandofileRoute,
            path: ["routes", index, "hostname"],
            message: `${problem.message} Service ${route.service} would receive it.`,
            suggestion: `${problem.suggestion} If the Landofile does not declare this route, update the plugin or feature that generates it.`,
          },
        ];
  });

const planPolicyIssues = (routes: ReadonlyArray<RoutePlan>): ReadonlyArray<ValidationIssue> => [
  ...uncoverableHttpsRouteIssues(routes),
  ...invalidBackendTlsIssues(routes),
  ...unroutableHostnameIssues(routes),
];

const invalidPlan = (appRoot: string, issues: ReadonlyArray<ValidationIssue>) =>
  new LandofileValidationError({
    message: `Planned AppPlanBase is invalid (${issues.length} ${issues.length === 1 ? "issue" : "issues"}).`,
    remediation: "Correct the reported plan fields or the plugin that produced them.",
    file: appRoot,
    issues,
  });

const planSchemaIssues = (plan: unknown, cause: Parameters<typeof validationIssuesFromCause>[0]) =>
  validationIssuesFromCause(cause, { fallback: "Invalid AppPlanBase." }).map((issue) => {
    if (
      issue.path[0] !== "routes" ||
      typeof issue.path[1] !== "number" ||
      !Predicate.isObject(plan) ||
      !Array.isArray(plan.routes)
    )
      return issue;
    const route: unknown = plan.routes[issue.path[1]];
    if (!Predicate.isObject(route)) return issue;
    return {
      ...issue,
      rule: issue.rule ?? ConfigLintRule.LandofileRoute,
      message: `Route for service ${String(route.service)} with hostname ${String(route.hostname)}: ${issue.message}`,
      ...(issue.suggestion === undefined && issue.path[2] === "hostname"
        ? {
            suggestion:
              "Correct the authored route hostname, or update the plugin or feature that generated it.",
          }
        : {}),
    };
  });

export const decodeAppPlan = (
  appRoot: string,
  plan: unknown,
): Effect.Effect<CurrentExecutableAppPlan, LandofileValidationError> => {
  const decoded = Schema.decodeUnknownResult(CurrentExecutableAppPlan)(plan);
  const issues = Result.isSuccess(decoded)
    ? planPolicyIssues(decoded.success.routes)
    : planSchemaIssues(plan, decoded.failure);
  if (Result.isSuccess(decoded) && issues.length === 0) return Effect.succeed(decoded.success);
  return Effect.fail(invalidPlan(appRoot, issues));
};

export const validateAppPlan = (
  appRoot: string,
  plan: AppPlanBase,
): Effect.Effect<void, LandofileValidationError> => {
  const encoded = Schema.encodeUnknownResult(CurrentExecutableAppPlan)(plan);
  const issues = Result.isSuccess(encoded)
    ? planPolicyIssues(plan.routes)
    : planSchemaIssues(plan, encoded.failure);
  return issues.length === 0 ? Effect.void : Effect.fail(invalidPlan(appRoot, issues));
};

/** Cached plans skip decodeAppPlan, so the cache-hit path re-applies the coverage policy. */
export const assertRoutesCertificateCoverable = (appRoot: string, routes: ReadonlyArray<RoutePlan>) => {
  const issues = planPolicyIssues(routes);
  return issues.length === 0 ? Effect.void : Effect.fail(invalidPlan(appRoot, issues));
};
