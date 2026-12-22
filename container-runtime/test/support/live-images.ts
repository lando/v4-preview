import type { AppPlan } from "@lando/sdk/schema";
import { Effect } from "effect";

/** Distinct registry image references a plan's services need, in plan order. */
export const planImageRefs = (plan: Pick<AppPlan, "services">): ReadonlyArray<string> => [
  ...new Set(
    Object.values(plan.services).flatMap((service) =>
      service.artifact?.kind === "ref" ? [service.artifact.ref] : [],
    ),
  ),
];

/**
 * Acquire every registry image a plan needs before a live suite calls
 * `bringUp` directly, so the suite also passes on a machine that has not
 * pulled them yet. `pull` is the provider's image pull; callers pass policy
 * `missing` so already-present images cost no network round trip. Built
 * artifacts are the caller's responsibility and are skipped here.
 */
export const acquirePlanImages = <E>(
  plan: Pick<AppPlan, "services">,
  pull: (ref: string) => Effect.Effect<unknown, E>,
): Effect.Effect<void, E> => Effect.forEach(planImageRefs(plan), pull, { discard: true });
