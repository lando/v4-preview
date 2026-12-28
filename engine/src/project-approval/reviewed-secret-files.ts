import type { AppPlanBase } from "@lando/sdk/schema";

const reviewed = new WeakMap<AppPlanBase["metadata"], ReadonlySet<string>>();

/** Keep the physical host files a review admitted with the in-process projections of its plan. */
export const rememberReviewedSecretFiles = (
  plan: Pick<AppPlanBase, "metadata">,
  physicalPaths: ReadonlySet<string>,
): void => {
  reviewed.set(plan.metadata, physicalPaths);
};

export const reviewedSecretFile = (plan: Pick<AppPlanBase, "metadata">, physicalPath: string): boolean =>
  reviewed.get(plan.metadata)?.has(physicalPath) ?? false;
