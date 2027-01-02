import type { AppPlanBase, ProviderCapabilities, ServicePlan, WorkspaceClaim } from "@lando/sdk/schema";
import { Predicate } from "effect";

export type ResourceCeiling = Pick<WorkspaceClaim, "cpus" | "memoryBytes">;

const DECIMAL_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)$/u;

const positiveNumber = (value: unknown): number | undefined => {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value === "string" && DECIMAL_TEXT.test(value)) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
};

/** Whether live provider capabilities support per-container `deploy.resources` ceilings. */
export const providerSupportsResourceCeilings = (capabilities: ProviderCapabilities): boolean =>
  capabilities.composeSpec === "native" &&
  capabilities.composeKnobs?.supported.includes("deploy.resources") === true;

const capServiceResources = (service: ServicePlan, claim: ResourceCeiling): ServicePlan => {
  const currentCompose = Predicate.isObject(service.extensions.compose) ? service.extensions.compose : {};
  const currentDeploy = Predicate.isObject(currentCompose.deploy) ? currentCompose.deploy : {};
  const currentResources = Predicate.isObject(currentDeploy.resources) ? currentDeploy.resources : {};
  const currentLimits = Predicate.isObject(currentResources.limits) ? currentResources.limits : {};
  const currentReservations = Predicate.isObject(currentResources.reservations)
    ? currentResources.reservations
    : undefined;

  const authoredCpus = positiveNumber(currentLimits.cpus);
  const effectiveCpus = authoredCpus === undefined ? claim.cpus : Math.min(authoredCpus, claim.cpus);

  const authoredMemory = positiveNumber(currentLimits.memory);
  const effectiveMemory =
    authoredMemory === undefined ? claim.memoryBytes : Math.min(authoredMemory, claim.memoryBytes);

  const nextLimits: Record<string, unknown> = {
    ...currentLimits,
    cpus: effectiveCpus,
    memory: effectiveMemory,
  };

  let nextReservations: Record<string, unknown> | undefined = currentReservations
    ? { ...currentReservations }
    : undefined;
  const reservedMemory = nextReservations === undefined ? undefined : positiveNumber(nextReservations.memory);
  if (nextReservations !== undefined && reservedMemory !== undefined && reservedMemory > effectiveMemory) {
    nextReservations = { ...nextReservations, memory: effectiveMemory };
  }

  return {
    ...service,
    extensions: {
      ...service.extensions,
      compose: {
        ...currentCompose,
        deploy: {
          ...currentDeploy,
          resources: {
            ...currentResources,
            limits: nextLimits,
            ...(nextReservations === undefined ? {} : { reservations: nextReservations }),
          },
        },
      },
    },
  };
};

/**
 * Applies a workspace's admitted CPU and memory claim as per-container `deploy.resources` ceilings
 * across every service container in `plan` (including generated companions and prepare jobs) without
 * modifying any Landofile or writing to the ordinary `app-plan` cache.
 */
export const applyWorkspaceResourceCeiling = <P extends AppPlanBase>(plan: P, claim: ResourceCeiling): P => ({
  ...plan,
  services: Object.fromEntries(
    Object.entries(plan.services).map(([name, service]) => [name, capServiceResources(service, claim)]),
  ),
});
