import { CapabilityError } from "@lando/sdk/errors";
import type { ServicePlan } from "@lando/sdk/schema";
import { type CapabilityContext, capabilityRemediation } from "./compose-capabilities.ts";

/** Refusals for services whose image build would run without the secrets it asks for. */
export const buildSecretCapabilityErrors = (
  context: CapabilityContext,
  services: Readonly<Record<string, Pick<ServicePlan, "name" | "buildSecrets">>>,
): readonly CapabilityError[] =>
  context.capabilities.buildSecrets
    ? []
    : Object.values(services)
        .filter(({ buildSecrets }) => (buildSecrets?.length ?? 0) > 0)
        .map(
          ({ name }) =>
            new CapabilityError({
              message: `Provider ${String(context.provider)} cannot give secrets to an image build, which service ${name} needs.`,
              service: String(name),
              key: "build.secrets",
              feature: "build secrets",
              capability: "buildSecrets",
              providerId: String(context.provider),
              remediation: capabilityRemediation(
                { ...context, capabilities: { ...context.capabilities, providerExtensions: [] } },
                `Move the step that needs the secret to services.${name}.build.app and list the secret under services.${name}.secrets, which gives the running service a file at /run/secrets/<name>`,
                (alternative) => alternative.buildSecrets,
              ),
            }),
        );
