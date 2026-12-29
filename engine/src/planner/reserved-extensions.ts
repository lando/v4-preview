import { LandofileValidationError } from "@lando/sdk/errors";
import { type ProviderExtensionConfig, validationIssue } from "@lando/sdk/schema";

// Authored provider settings share the plan's extension map with private runtime markers.
const LANDO_EXTENSION_NAMESPACE = "@lando/core/";

const refusalOf = (key: string, service: string) => {
  if (key.startsWith(LANDO_EXTENSION_NAMESPACE))
    return {
      message: `Provider extensions cannot set Lando's private ${key} extension.`,
      suggestion:
        "Remove this entry from the service's providers map; Lando stamps its own extension keys during planning.",
    };
  // The plan keeps a service's own Compose settings there, after checking each one.
  if (key === "compose")
    return {
      message: `Service ${service} has Compose settings under providers.compose, where Lando does not read them.`,
      suggestion: "Set them on the service itself.",
    };
  return undefined;
};

export const validateAuthoredProviderExtensions = (input: {
  readonly file: string;
  readonly serviceName: string;
  readonly providers: ProviderExtensionConfig | undefined;
}): LandofileValidationError | undefined => {
  for (const key of Object.keys(input.providers ?? {})) {
    const refusal = refusalOf(key, input.serviceName);
    if (refusal === undefined) continue;
    const { message, suggestion } = refusal;
    return new LandofileValidationError({
      file: input.file,
      message,
      remediation: suggestion,
      issues: [
        { ...validationIssue(["services", input.serviceName, "providers", key], message), suggestion },
      ],
    });
  }
  return undefined;
};
