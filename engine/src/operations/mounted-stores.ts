import type { ServicePlan } from "@lando/sdk/schema";

// Selected bring-up must not provision volumes used only by unselected services.
export const mountedStoreNames = (services: Readonly<Record<string, ServicePlan>>): ReadonlySet<string> =>
  new Set(
    Object.values(services).flatMap((service) =>
      service.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.store] : [])),
    ),
  );
