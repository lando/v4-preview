import { type ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { PreFinalizationServicePlan } from "./draft.ts";

export function applyAuthoredDependencies(servicePlan: ServicePlan, service: ServiceConfig): ServicePlan;
export function applyAuthoredDependencies(
  servicePlan: PreFinalizationServicePlan,
  service: ServiceConfig,
): PreFinalizationServicePlan;
export function applyAuthoredDependencies(
  servicePlan: PreFinalizationServicePlan,
  service: ServiceConfig,
): PreFinalizationServicePlan {
  const authoredDependencies = new Map(
    (service.depends_on ?? []).map((dependency) => [
      dependency.service,
      {
        service: ServiceName.make(dependency.service),
        condition: dependency.condition ?? "service_started",
        required: dependency.required ?? true,
      },
    ]),
  );
  if (authoredDependencies.size === 0) return servicePlan;

  const contributedServices = new Set(servicePlan.dependsOn.map((dependency) => dependency.service));
  return {
    ...servicePlan,
    dependsOn: [
      ...servicePlan.dependsOn.map(
        (dependency) => authoredDependencies.get(dependency.service) ?? dependency,
      ),
      ...[...authoredDependencies]
        .filter(([service]) => !contributedServices.has(ServiceName.make(service)))
        .map(([, dependency]) => dependency),
    ],
  } as PreFinalizationServicePlan;
}
