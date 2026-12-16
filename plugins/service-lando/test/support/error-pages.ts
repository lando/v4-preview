import { expect } from "bun:test";
import { Buffer } from "node:buffer";

import type { ServicePlan } from "@lando/sdk/schema";

import { LANDO_ERROR_PAGES_BUILD_STEP_ID } from "../../src/services/http-errors.ts";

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

/** The exact file bytes the shared image build step writes. */
export const sharedImageFileFrom = (plan: ServicePlan, path: string): string => {
  const step = buildStepsOf(plan).find((candidate) => candidate.id === LANDO_ERROR_PAGES_BUILD_STEP_ID);
  if (step === undefined) throw new Error("Plan is missing the shared image build step");
  const command = typeof step.command === "string" ? step.command : step.command.join("\n");
  for (const [, content, target] of command.matchAll(
    /printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d > ([^;]+)/gu,
  )) {
    if (target === path && content !== undefined) return Buffer.from(content, "base64").toString("utf8");
  }
  throw new Error(`No image write found for ${path}`);
};

/**
 * Proves the shared 403/404 pages reach the image through the one build step
 * every Lando-owned web server installs, rather than through a launcher write.
 */
export const expectSharedErrorPagesBuildStep = (plan: ServicePlan): void => {
  const step = buildStepsOf(plan).find((candidate) => candidate.id === LANDO_ERROR_PAGES_BUILD_STEP_ID);
  expect(step).toBeDefined();
  expect(step?.user).toBe("root");
  const command = JSON.stringify(step?.command);
  expect(command).toContain("/usr/share/lando/errors/403.html");
  expect(command).toContain("/usr/share/lando/errors/404.html");
};
