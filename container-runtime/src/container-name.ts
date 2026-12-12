import { type AppPlanBase, landoNativeAppSlug, landoServiceContainerName } from "@lando/sdk/schema";

export const serviceContainerName = (plan: Pick<AppPlanBase, "slug" | "identity">, service: string): string =>
  landoServiceContainerName(landoNativeAppSlug(plan), service);
