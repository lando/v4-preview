import { parkRefusal } from "@lando/container-runtime/parking";
import { type ServiceNotFoundError, ServiceParkError } from "@lando/sdk/errors";
import { type AppPlanBase, type ServiceName, type ServicePlan, clonedServiceParent } from "@lando/sdk/schema";
import { Effect } from "effect";
import { appSteps } from "../services/build-app-plan.ts";
import { rebuildPlanForServices, validateRequested } from "./service-selection.ts";

/**
 * Marks the named services parked: their containers hold Lando's process instead of their own, so
 * they have no health or readiness to wait for, and a parked dependency of another parked service
 * only has to be started. Routes, certificates, stores, mounts, and environment are unchanged.
 */
export const parkServices = <P extends AppPlanBase>(plan: P, names: ReadonlyArray<ServiceName>): P => {
  const parked = new Set(names.map(String));
  const park = (service: ServicePlan): ServicePlan => {
    const { healthcheck: _healthcheck, readiness: _readiness, readinessSource: _source, ...held } = service;
    return {
      ...held,
      parked: true,
      dependsOn: service.dependsOn.map((dependency) =>
        dependency.condition === "service_healthy" && parked.has(String(dependency.service))
          ? { ...dependency, condition: "service_started" }
          : dependency,
      ),
    };
  };
  return {
    ...plan,
    services: Object.fromEntries(
      Object.entries(plan.services).map(([name, service]) => [
        name,
        parked.has(name) ? park(service) : service,
      ]),
    ),
  };
};

/** Names of the services a plan parks, in plan order. */
export const parkedServiceNames = (plan: AppPlanBase): ReadonlyArray<ServiceName> =>
  Object.values(plan.services).flatMap((service) => (service.parked === true ? [service.name] : []));

const refuse = (plan: AppPlanBase, fields: Omit<ConstructorParameters<typeof ServiceParkError>[0], "app">) =>
  Effect.fail(new ServiceParkError({ app: plan.name, ...fields }));

/**
 * The selected-start plan that parks exactly the requested services. Their prerequisites start
 * normally; their companions are left out. Every refusal is plan math, before any provider call.
 */
export const selectParkedStartPlan = <P extends AppPlanBase>(
  plan: P,
  requested: ReadonlyArray<ServiceName> | undefined,
): Effect.Effect<P, ServiceNotFoundError | ServiceParkError> =>
  selectParkedStartPlanImpl(plan, requested);

const selectParkedStartPlanImpl = Effect.fnUntraced(function* <P extends AppPlanBase>(
  plan: P,
  requested: ReadonlyArray<ServiceName> | undefined,
): Effect.fn.Return<P, ServiceNotFoundError | ServiceParkError> {
  const names = yield* validateRequested(plan, requested);
  if (names.length === 0)
    return yield* refuse(plan, {
      reason: "selection-required",
      message: "A parked start needs at least one service to park.",
      remediation: "Name each service to park with `--service`, for example `lando start -s web --park`.",
    });
  for (const name of names) {
    const service = plan.services[name];
    if (service === undefined) continue;
    const refusal = parkRefusal(plan, service);
    switch (refusal) {
      case undefined:
        break;
      case "companion": {
        const parent = clonedServiceParent(service);
        return yield* refuse(plan, {
          reason: refusal,
          service: String(name),
          message: `Service ${name} is generated for ${parent}, so it cannot be parked.`,
          remediation: `Park ${parent} instead, or start ${name} without \`--park\`.`,
        });
      }
      case "completion-intent":
        return yield* refuse(plan, {
          reason: refusal,
          service: String(name),
          message: `Service ${name} runs to completion before other services start, so it cannot be parked.`,
          remediation: `Start ${name} without \`--park\`.`,
        });
      case "database":
        return yield* refuse(plan, {
          reason: refusal,
          service: String(name),
          message: `Service ${name} holds a database or versioned data, so it cannot be parked.`,
          remediation: `Start ${name} without \`--park\`; use \`lando exec ${name}\` once it runs.`,
        });
      default:
        return refusal satisfies never;
    }
  }
  const parked = new Set(names.map(String));
  const selected = rebuildPlanForServices(plan, names, parked);
  for (const service of Object.values(selected.services)) {
    if (parked.has(String(service.name))) continue;
    const dependency = service.dependsOn.find((entry) => parked.has(String(entry.service)));
    if (dependency !== undefined)
      return yield* refuse(plan, {
        reason: "parked-dependency",
        service: String(service.name),
        dependency: String(dependency.service),
        message: `Service ${service.name} starts normally in this request but depends on ${dependency.service}, which it parks.`,
        remediation: `Park ${service.name} too, or start ${dependency.service} without \`--park\`.`,
      });
  }
  const steps = appSteps(selected);
  const parkedSteps = new Map(
    steps.flatMap(({ step }) => (parked.has(String(step.service)) ? [[step.id, String(step.service)]] : [])),
  );
  for (const { step } of steps) {
    if (parked.has(String(step.service))) continue;
    const owner = step.dependsOn.map((id) => parkedSteps.get(id)).find((name) => name !== undefined);
    if (owner !== undefined)
      return yield* refuse(plan, {
        reason: "parked-build-step",
        service: String(step.service),
        dependency: owner,
        message: `Service ${step.service} has a build step that waits for a build step of ${owner}, which is skipped while ${owner} is parked.`,
        remediation: `Start ${owner} without \`--park\`.`,
      });
  }
  return parkServices(selected, names);
});
