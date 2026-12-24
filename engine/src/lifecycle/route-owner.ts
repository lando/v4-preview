import {
  type AbsolutePath,
  AppId,
  type AppPlanBase,
  type AppRouteOwner,
  appIdentityKey,
  planAppIdentity,
  planAppKind,
} from "@lando/sdk/schema";
import { isManagedScratchPlan } from "../scratch-app/identity.ts";

export const routeOwnerFromScratch = (id: string): AppRouteOwner => ({
  id: AppId.make(id),
  kind: "scratch",
  ownerKey: appIdentityKey("owner", `scratch:${id}`),
});

/** Owner of routes published for a canonical app root when no applied plan records its identity. */
export const routeOwnerFromRoot = (
  app: { readonly id: string; readonly kind: AppRouteOwner["kind"] },
  canonicalRoot: AbsolutePath,
): AppRouteOwner => ({
  id: AppId.make(app.id),
  kind: app.kind,
  ownerKey: appIdentityKey("owner", canonicalRoot),
});

export const routeOwnerFromPlan = (
  plan: Pick<AppPlanBase, "id" | "root" | "identity" | "extensions">,
): AppRouteOwner => {
  const kind = planAppKind(plan);
  return kind === "scratch" && !isManagedScratchPlan(plan)
    ? routeOwnerFromScratch(plan.id)
    : { id: plan.id, kind, ownerKey: planAppIdentity(plan).ownerKey };
};

export const routeOwnerFromGlobalTeardown = (resolved: {
  readonly paths: { readonly root: AbsolutePath };
  readonly evidence:
    | {
        readonly kind: "applied";
        readonly plan: Pick<AppPlanBase, "id" | "root" | "identity" | "extensions">;
      }
    | { readonly kind: "orphans" | "owned" | "absent" };
}): AppRouteOwner => {
  const evidence = resolved.evidence;
  switch (evidence.kind) {
    case "applied":
      return routeOwnerFromPlan(evidence.plan);
    case "orphans":
    case "owned":
    case "absent":
      return routeOwnerFromRoot({ id: "global", kind: "global" }, resolved.paths.root);
    default:
      return evidence satisfies never;
  }
};
