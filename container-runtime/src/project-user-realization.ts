/**
 * How a provider realizes a service's project user.
 *
 * The planner records the realization on the service because it is part of
 * what the container was created with, and the provider cannot recover it from
 * the identity alone: a keep-id plan and a renumbered plan can carry the same
 * numeric ids. Omission is the keep-id realization.
 */
import type { ServicePlan } from "@lando/sdk/schema";

export const PROJECT_USER_MAPPING_EXTENSION_KEY = "@lando/core/project-user-mapping";

export type ProjectUserRealization = "userns-keep-id" | "image-renumber";

/** The realization recorded on a planned service; omission keeps the namespace mapping. */
export const serviceProjectUserMapping = (service: ServicePlan): ProjectUserRealization =>
  service.extensions[PROJECT_USER_MAPPING_EXTENSION_KEY] === "image-renumber"
    ? "image-renumber"
    : "userns-keep-id";

/**
 * The container process identity a derived service takes from its source's
 * realized project user. It sits apart from `ServicePlan.user`, which stays
 * the source's build and planned process user.
 */
export const PROCESS_USER_EXTENSION_KEY = "@lando/core/process-user";

/** The runtime process identity stamped on a service; other values are ignored. */
export const serviceProcessUser = (service: Pick<ServicePlan, "extensions">): string | undefined => {
  const value = service.extensions[PROCESS_USER_EXTENSION_KEY];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};
