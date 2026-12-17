import { type AppPlanBase, ServiceName, type ServicePlan, clonedServiceParent } from "@lando/sdk/schema";
import { derivedServiceSource } from "../planner/derived-source.ts";

export type ServiceConfigOwner = Pick<
  ServicePlan,
  "name" | "type" | "extensions" | "environment" | "connection" | "projectUserExplanation"
>;

export const serviceConfigOwnerName = (service: ServicePlan): ServiceName => {
  const source = derivedServiceSource(service);
  return source === undefined ? service.name : ServiceName.make(source);
};

/** A selected worker stands in for its config owner only if the source is absent. */
export const serviceConfigOwners = (
  services: AppPlanBase["services"],
  options?: { readonly includeGeneratedClones: boolean },
): readonly ServiceConfigOwner[] => {
  const owners = new Map<ServiceName, ServiceConfigOwner>();
  for (const service of Object.values(services)) {
    if (options?.includeGeneratedClones !== true && clonedServiceParent(service) !== undefined) continue;
    const name = serviceConfigOwnerName(service);
    if (name === service.name) owners.set(name, service);
    else if (!Object.hasOwn(services, name) && !owners.has(name)) owners.set(name, { ...service, name });
  }
  return [...owners.values()];
};
