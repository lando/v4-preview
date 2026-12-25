import {
  ConfigLintRule,
  ServiceName,
  type ValidationIssuePath,
  suggestionForUnknownKey,
} from "@lando/sdk/schema";
import { Context } from "effect";
import type { PlannerIssue } from "./resolved-validation.ts";

/** Global admission can remove a known service without making its authored reference a typo. */
export const ExcludedGlobalPrimaryTargets = Context.Reference<readonly string[]>(
  "@lando/engine/ExcludedGlobalPrimaryTargets",
  { defaultValue: () => [] },
);

type PrimaryElection =
  | { readonly status: "settled"; readonly primary: ServiceName | undefined }
  | { readonly status: "unknown"; readonly primary: undefined }
  | { readonly status: "invalid"; readonly primary: undefined; readonly issue: PlannerIssue };

export const electPrimaryService = (input: {
  readonly services: readonly string[];
  readonly explicit: ServiceName | undefined;
  readonly uncertainPaths?: readonly ValidationIssuePath[] | undefined;
}): PrimaryElection => {
  const { services, explicit, uncertainPaths } = input;
  if (
    uncertainPaths?.some((path) => {
      const [key, name] = path;
      return (
        key === undefined ||
        key === "primary" ||
        (key === "services" && (path.length <= 2 || typeof name !== "string" || !services.includes(name)))
      );
    })
  )
    return { status: "unknown", primary: undefined };
  if (explicit !== undefined) {
    if (services.includes(explicit)) return { status: "settled", primary: explicit };
    const names = [...services].sort();
    const closest = suggestionForUnknownKey(explicit, names);
    return {
      status: "invalid",
      primary: undefined,
      issue: {
        rule: ConfigLintRule.LandofileService,
        reason: "unknown-primary-service",
        path: ["primary"],
        message: `Primary service ${JSON.stringify(explicit)} is not defined by the app.`,
        suggestion:
          names.length === 0
            ? "Remove primary or define the service under services."
            : `${closest === undefined ? "" : `${closest} `}Set primary to one of: ${names.join(", ")}.`,
      },
    };
  }
  const name = services.length === 1 ? services[0] : services.find((name) => name === "web");
  return { status: "settled", primary: name === undefined ? undefined : ServiceName.make(name) };
};
