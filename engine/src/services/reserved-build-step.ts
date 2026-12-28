import {
  AUTHORED_BUILD_STEP_PREFIX,
  isAuthoredBuildStep,
} from "@lando/container-runtime/authored-build-step";
import { ServiceFeatureError } from "@lando/sdk/errors";
import type { ServiceBuildStepIntent } from "@lando/sdk/services";

/** Refuse a feature step that claims to be the author's, which would give it the service's build secrets. */
export const reservedBuildStepError = (
  feature: string,
  steps: ReadonlyArray<ServiceBuildStepIntent>,
): ServiceFeatureError | undefined => {
  const reserved = steps.find(isAuthoredBuildStep);
  return reserved === undefined
    ? undefined
    : new ServiceFeatureError({
        feature,
        message: `Build step ${reserved.id} uses the reserved ${AUTHORED_BUILD_STEP_PREFIX} prefix.`,
        remediation: "Rename the build step and its dependencies to use a feature-specific prefix.",
      });
};
