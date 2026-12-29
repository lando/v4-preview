import { AppResolveError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  type AppPlanBase,
  type AppRef,
  type ResourceOwnership,
  appIdentityKey,
} from "@lando/sdk/schema";
import { SCRATCH_EXTENSION_KEY } from "../scratch-app/identity.ts";

/** Root matching is separate: scratch identities can share a user app's root. */
export const matchesAppPlanIdentity = (plan: AppPlanBase, app: Pick<AppRef, "kind" | "id">): boolean =>
  app.kind === "scratch"
    ? plan.id === app.id && Object.hasOwn(plan.extensions, SCRATCH_EXTENSION_KEY)
    : !Object.hasOwn(plan.extensions, SCRATCH_EXTENSION_KEY);

/** An applied plan can disambiguate an ownership hint only for the same provider, id and root. */
export const appResourceMatcher =
  (plans: readonly AppPlanBase[], root: AbsolutePath, app: Pick<AppRef, "kind" | "id">) =>
  (providerId: string, appId: string): boolean => {
    const plan = plans.find(
      (candidate) =>
        candidate.provider === providerId && candidate.id === appId && candidate.identity?.appRoot === root,
    );
    return plan === undefined
      ? app.kind !== "scratch" || app.id === appId
      : matchesAppPlanIdentity(plan, app);
  };

export const ownershipMismatch = (
  hints: ResourceOwnership,
  providerId: string | undefined,
  root: AbsolutePath,
) => {
  const owner = appIdentityKey("owner", root);
  if (hints.appRoot === root && hints.ownerKey === owner && hints.providerId === providerId) return;
  const id = providerId ?? hints.providerId;
  return new AppResolveError({
    message: `The ${id} ownership record for ${root} was written for a different app root or provider.`,
    reason: "mismatch",
    detail: "provider-resources",
    remediation: `Remove resource-ownership/${owner}.json from the ${id} provider's state directory in Lando's data root, then run the same command again.`,
  });
};
