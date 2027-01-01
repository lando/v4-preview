import type { HealthcheckTargetUnsupportedError, ServiceNotReadyError } from "@lando/sdk/errors";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { isAdmissionError } from "../execution/admission.ts";
import { publishGlobalRoutes, routerBackingServices } from "../global-app/routing.ts";
import { globalServiceGroupError, serviceGroups } from "../operations/global-service-groups.ts";
import { inspectAppliedService, waitForServiceReadiness } from "../operations/service-readiness.ts";
import { settleOrdinaryFailure } from "./failure-compensation.ts";
import type { GlobalGroups } from "./startup-completion.ts";

export const completeGlobalGroups = Effect.fn("StartupCompletion.globalGroups")(function* <E>(
  request: GlobalGroups<E>,
) {
  const { provider, outcome, signal } = request;
  const groups = yield* Effect.forEach(
    serviceGroups(outcome.services),
    Effect.fnUntraced(function* (services) {
      const result = yield* settleOrdinaryFailure(
        waitForServiceReadiness({
          provider,
          plan: outcome.builtPlan,
          services: services.map((service) => service.name),
          credentialUnready: outcome.credentialUnready,
          ...(signal === undefined ? {} : { signal }),
        }),
      );
      if (Result.isSuccess(result)) return { services, result };
      if (isAdmissionError(result.failure)) return yield* result.failure;
      return { services, result: Result.fail(result.failure) };
    }),
    { concurrency: "unbounded" },
  );
  const failures: {
    readonly names: readonly string[];
    readonly error: E | ServiceNotReadyError | HealthcheckTargetUnsupportedError;
  }[] = [...outcome.failures];
  for (const { services, result } of groups) {
    if (Result.isSuccess(result)) continue;
    if (result.failure._tag === "HostApprovalRequiredError") return yield* Effect.fail(result.failure);
    failures.push({ names: services.map((service) => String(service.name)), error: result.failure });
  }
  const completed = {
    builtPlan: outcome.builtPlan,
    changes: outcome.changes,
    services: groups.flatMap((group) => (Result.isSuccess(group.result) ? group.services : [])),
    ready: groups.flatMap((group) => (Result.isSuccess(group.result) ? group.result.success : [])),
    failures,
  };
  const error = globalServiceGroupError<E | ServiceNotReadyError | HealthcheckTargetUnsupportedError>(
    request.operation,
    completed,
  );
  if (error !== undefined) return yield* Effect.fail(error);
  const publication = yield* publishGlobalRoutes(
    request.router,
    provider,
    outcome.builtPlan,
    {
      started: new Set(completed.services.map((service) => service.name)),
      failed: new Set(),
    },
    request.beforeRoutes,
  );
  if (publication?.kind !== "replaced") return completed;
  // Router setup can recreate the router on other host ports after readiness observed it.
  const applied = yield* (yield* RuntimeProviderRegistry).readAppliedPlanStrict(outcome.builtPlan);
  const backing = new Set(routerBackingServices(outcome.builtPlan, request.router.id));
  const moved = completed.services.filter(({ name }) => backing.has(name));
  const observed = new Map(
    yield* Effect.forEach(moved, ({ name }) =>
      inspectAppliedService({ provider, plan: outcome.builtPlan, service: name }).pipe(
        Effect.map((runtime) => [String(name), runtime] as const),
      ),
    ),
  );
  const changes = { ...outcome.changes };
  for (const row of completed.ready) {
    const change = changes[row.name];
    const containerId = observed.get(row.name)?.containerId;
    // Setup only moves ports, so a new container means it republished the router. One this command created stays created.
    if (
      change !== undefined &&
      change.action !== "created" &&
      containerId !== undefined &&
      containerId !== row.runtime.containerId
    )
      changes[row.name] = { ...change, action: "replaced", reason: change.reason ?? "publish-port" };
  }
  return {
    ...completed,
    changes,
    builtPlan: {
      ...outcome.builtPlan,
      services: {
        ...outcome.builtPlan.services,
        ...Object.fromEntries(
          moved.map((service) => [service.name, applied?.services[service.name] ?? service]),
        ),
      },
    },
    ready: completed.ready.map((row) => {
      const runtime = observed.get(row.name);
      return runtime === undefined ? row : { ...row, runtime };
    }),
  };
});
