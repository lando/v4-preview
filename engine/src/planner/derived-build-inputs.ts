import type { ServicePlan } from "@lando/sdk/schema";
import {
  SERVICE_FEATURES_EXTENSION_KEY,
  serviceFeatureBuildSteps,
  serviceFeatureExtension,
} from "./extensions.ts";

export const inheritDerivedBuildInputs = (service: ServicePlan, source: ServicePlan): ServicePlan => ({
  ...service,
  ...(source.buildSecrets === undefined ? {} : { buildSecrets: source.buildSecrets }),
  extensions: {
    ...service.extensions,
    [SERVICE_FEATURES_EXTENSION_KEY]: {
      ...serviceFeatureExtension(service.extensions),
      // Finalization adds ownership, renumber and redirect steps to the source.
      // Use those exact build inputs without inheriting app-phase steps.
      buildSteps: serviceFeatureBuildSteps(source.extensions).filter((step) => step.phase !== "app"),
    },
  },
});
