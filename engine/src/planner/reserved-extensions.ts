import { LandofileValidationError } from "@lando/sdk/errors";
import { type ProviderExtensionConfig, validationIssue } from "@lando/sdk/schema";

// Authored provider settings share the plan's extension map with private runtime markers.
const LANDO_EXTENSION_NAMESPACE = "@lando/core/";

export const validateAuthoredProviderExtensions = (input: {
  readonly appRoot: string;
  readonly serviceName: string;
  readonly providers: ProviderExtensionConfig | undefined;
}): LandofileValidationError | undefined => {
  if (input.providers === undefined) return undefined;
  const key = Object.keys(input.providers).find((candidate) =>
    candidate.startsWith(LANDO_EXTENSION_NAMESPACE),
  );
  if (key === undefined) return undefined;
  const message = `Provider extensions cannot set Lando's private ${key} extension.`;
  const suggestion =
    "Remove this entry from the service's providers map; Lando stamps its own extension keys during planning.";
  return new LandofileValidationError({
    file: input.appRoot,
    message,
    remediation: suggestion,
    issues: [
      {
        ...validationIssue(["services", input.serviceName, "providers", key], message),
        suggestion,
      },
    ],
  });
};
