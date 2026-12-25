import { ConfigLintRule, type ValidationIssue } from "@lando/sdk/schema";
import type { ServiceEndpointProjection } from "./endpoint-availability.ts";

type ServiceSettingsWarning = ValidationIssue & {
  readonly rule: typeof ConfigLintRule.ServiceSettings;
  readonly severity: "warning";
};

/** The warnings each service's features returned from `validateEffective`, at their authored paths. */
export const serviceSettingsWarnings = (
  services: ReadonlyMap<string, ServiceEndpointProjection>,
): readonly ServiceSettingsWarning[] =>
  [...services].flatMap(([name, { preparation }]) =>
    preparation._tag === "Unavailable"
      ? []
      : preparation.value.features
          .flatMap((feature) => feature.validation?.warnings ?? [])
          .map((warning) => ({
            ...warning,
            rule: ConfigLintRule.ServiceSettings,
            severity: "warning",
            path: ["services", name, ...warning.path],
          })),
  );
