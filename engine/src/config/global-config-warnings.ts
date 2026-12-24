import type { ConfigLayer, MergedConfigSources } from "@lando/paths/config-sources";
import {
  type LandoCommandWarning,
  formatValidationIssuePath,
  validationIssuesFromCause,
} from "@lando/sdk/schema";
import type { Schema, SchemaIssue } from "effect";
import { envVariablesAt } from "./global-config-errors.ts";

const excessPaths = (issue: SchemaIssue.Issue, path: readonly PropertyKey[] = []): readonly string[] => {
  switch (issue._tag) {
    case "Pointer":
      return excessPaths(issue.issue, [...path, ...issue.path]);
    case "Encoding":
      return excessPaths(issue.issue, path);
    case "Composite":
    case "AnyOf":
      return issue.issues.flatMap((child) => excessPaths(child, path));
    case "Filter":
      return excessPaths(issue.issue, path);
    case "UnexpectedKey":
      return [JSON.stringify(path.map((key) => (typeof key === "number" ? key : String(key))))];
    default:
      return [];
  }
};

const sourceLabel = (layer: ConfigLayer): string =>
  "file" in layer ? (layer.layer === "config-file" ? "config.yml" : layer.file) : layer.layer;

const sourceContext = (layer: ConfigLayer, path: string) =>
  "file" in layer ? { path, file: layer.file } : { path, layer: layer.layer };

/** A warning for each path-like setting whose decoded value holds control characters. */
export const controlCharacterWarnings = (stack: readonly ConfigLayer[]): LandoCommandWarning[] => {
  const warnings: LandoCommandWarning[] = [];
  for (const layer of stack) {
    for (const [key, value] of Object.entries(layer.tree)) {
      if (
        typeof value === "string" &&
        [...value].some((char) => char.charCodeAt(0) < 32) &&
        (key.endsWith("Root") || /^[A-Za-z]:/.test(value))
      ) {
        const path = formatValidationIssuePath([key]);
        const fileBacked = "file" in layer;
        const variable = layer.layer === "env" ? layer.variables.get(JSON.stringify([key])) : undefined;
        warnings.push({
          code: "LANDO_CONFIG_CONTROL_CHARACTER",
          message: fileBacked
            ? `${sourceLabel(layer)} ${path} decoded with control characters. Double-quoted YAML treats \\t and \\n as escapes.`
            : `${sourceLabel(layer)} ${path} contains control characters.`,
          remediation: fileBacked
            ? "Use single quotes or \\\\."
            : layer.layer === "env"
              ? `Correct or unset ${variable ?? `the environment setting for ${path}`}.`
              : layer.layer === "host"
                ? `Correct ${path} in the host runtime configuration.`
                : `Check the host environment that supplies the default for ${path}.`,
          context: sourceContext(layer, path),
        } satisfies LandoCommandWarning);
      }
    }
  }
  return warnings;
};

/** A warning for each key the strict decode rejected as unknown, attributed to the layer that set it. */
export const unknownKeyWarnings = (
  failure: Schema.SchemaError,
  input: unknown,
  merged: MergedConfigSources,
): LandoCommandWarning[] => {
  const paths = new Set(excessPaths(failure.issue));
  return validationIssuesFromCause(failure, { input, renamedKeys: "config" }).flatMap((issue) => {
    if (!paths.has(JSON.stringify(issue.path))) return [];
    const origin = merged.originAt(issue.path).layer;
    const path = formatValidationIssuePath(issue.path);
    const setBy =
      origin.layer === "env"
        ? ` It is set by ${envVariablesAt(origin, issue.path).names.join(" and ")}.`
        : "";
    return [
      {
        code: "LANDO_CONFIG_UNKNOWN_KEY",
        message: `Unknown ${sourceLabel(origin)} key "${path}".${setBy}`,
        ...(issue.suggestion === undefined ? {} : { remediation: issue.suggestion }),
        context: sourceContext(origin, path),
      } satisfies LandoCommandWarning,
    ];
  });
};
