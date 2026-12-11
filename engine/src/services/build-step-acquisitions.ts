import { ServiceFeatureError } from "@lando/sdk/errors";
import { ServiceBuildAcquisition, type ServiceBuildStepIntent } from "@lando/sdk/services";
import { Schema } from "effect";

const isAcquisitionList = Schema.is(Schema.Array(ServiceBuildAcquisition));

/**
 * A feature's build steps enter the plan as declared, so an acquisition Lando cannot accept, such as
 * a git locator carrying a credential, is refused when the feature applies rather than at build time.
 * The error names the step and never repeats the declaration.
 */
export const invalidAcquisitionError = (
  feature: string,
  steps: ReadonlyArray<ServiceBuildStepIntent>,
): ServiceFeatureError | undefined => {
  const step = steps.find(
    (candidate) => candidate.acquisitions !== undefined && !isAcquisitionList(candidate.acquisitions),
  );
  return step === undefined
    ? undefined
    : new ServiceFeatureError({
        feature,
        message: `Build step ${step.id ?? "(unnamed)"} declares a source acquisition Lando cannot accept, such as a git locator with credentials.`,
        remediation:
          "Correct the feature's build-step acquisitions; a git locator must not carry a user name, password, or token, or update the plugin.",
      });
};
