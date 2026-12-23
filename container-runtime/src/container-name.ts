import { type AppPlanBase, landoNativeAppSlug, landoServiceContainerName } from "@lando/sdk/schema";

/**
 * The native container name of a planned service. The plan's scratch extension, when
 * present, puts the name in the scratch namespace (`s--<slug>`) so it cannot collide
 * with a user app named like the scratch id.
 */
export const serviceContainerName = (
  plan: Pick<AppPlanBase, "slug" | "identity"> & {
    readonly extensions?: Readonly<Record<string, unknown>> | undefined;
  },
  service: string,
): string => landoServiceContainerName(landoNativeAppSlug(plan), service);
