import { expect } from "bun:test";

import type { InlineMountPlan, ServicePlan } from "@lando/sdk/schema";

import { LANDO_ERROR_PAGE_DIR, landoErrorPageBytes } from "../../src/services/http-errors.ts";

interface PlannedBuildStep {
  readonly id?: string;
  readonly user?: string;
  readonly command: string | ReadonlyArray<string>;
}

export const buildStepsOf = (plan: ServicePlan): ReadonlyArray<PlannedBuildStep> => {
  const features = plan.extensions["@lando/core/service-features"] as
    | { readonly buildSteps?: ReadonlyArray<PlannedBuildStep> }
    | undefined;
  return features?.buildSteps ?? [];
};

/** The planned inline mount at `path`, or undefined when no inline mount targets it. */
export const inlineMountFrom = (plan: ServicePlan, path: string): InlineMountPlan | undefined =>
  plan.mounts.find((mount): mount is InlineMountPlan => mount.type === "inline" && mount.target === path);

/** The exact bytes the plan delivers to `path` through its inline mount. */
export const inlineFileFrom = (plan: ServicePlan, path: string): string => {
  const mount = inlineMountFrom(plan, path);
  if (mount === undefined) throw new Error(`Plan is missing an inline mount at ${path}`);
  return mount.content;
};

/**
 * Proves the shared 403/404 pages reach the service as read-only inline mounts,
 * rather than through an image build step or a launcher write.
 */
export const expectSharedErrorPagesInlineMounts = (plan: ServicePlan): void => {
  for (const status of [403, 404] as const) {
    const path = `${LANDO_ERROR_PAGE_DIR}/${String(status)}.html`;
    const mount = inlineMountFrom(plan, path);
    expect(mount).toMatchObject({
      type: "inline",
      target: path,
      content: landoErrorPageBytes(status),
      mode: 0o444,
      readOnly: true,
      origin: "service",
    });
  }
};
