import type {
  AppPlan,
  AppPlanBase,
  ServiceCreateConfig,
  ServiceCreateConfigMount,
  ServicePlan,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { plannedInfoMounts } from "./info-storage.ts";

/** What `lando info --create-config` reads: the desired plan, or null when the Landofile cannot plan. */
export interface InfoCreateConfigSource {
  readonly desired: AppPlan | null;
}

const createConfigMounts = (
  plan: AppPlanBase,
  service: ServicePlan,
): ReadonlyArray<ServiceCreateConfigMount> =>
  plannedInfoMounts(plan, service).planned.flatMap(({ fact, realized, provenance, delivery }) => {
    if (realized.type !== "bind" && realized.type !== "volume") return [];
    // A staged copy's private path is an apply-time detail; the authored file is what it copies.
    const source = delivery === "staged-copy" ? fact.source : realized.source;
    return [
      {
        type: realized.type,
        target: realized.target,
        ...(source === undefined ? {} : { source }),
        readOnly: realized.readOnly ?? false,
        ...(provenance === undefined ? {} : { provenance }),
        ...(delivery === undefined ? {} : { delivery }),
      },
    ];
  });

/**
 * The create request the next `lando start` would send for one info row. It always comes from
 * the desired plan: a recorded applied plan is never re-lowered and shown as what was sent.
 */
export const projectCreateConfig = (
  source: InfoCreateConfigSource,
  provider: Pick<RuntimeProviderShape, "id" | "describeCreateConfig">,
  serviceName: string,
): ServiceCreateConfig => {
  const desired = source.desired;
  if (desired === null)
    return {
      status: "unavailable",
      reason: "landofile-unavailable",
      message: "Lando cannot plan the current Landofile, so it cannot say what `lando start` would create.",
    };
  const service = Object.values(desired.services).find(({ name }) => name === serviceName);
  if (service === undefined)
    return {
      status: "unavailable",
      reason: "removed-from-landofile",
      message: `The Landofile no longer defines ${serviceName}, so \`lando start\` creates no container for it.`,
    };
  if (provider.describeCreateConfig === undefined)
    return {
      status: "unavailable",
      reason: "provider-unsupported",
      message: `Provider ${provider.id} cannot describe the containers it creates.`,
    };
  const described = provider.describeCreateConfig(desired, service);
  switch (described.status) {
    case "invalid":
      return { ...described, source: "desired" };
    case "described":
      return { ...described, source: "desired", mounts: createConfigMounts(desired, service) };
    default:
      return described satisfies never;
  }
};
