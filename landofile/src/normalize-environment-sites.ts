import { LandofileValidationError } from "@lando/sdk/errors";
import { normalizeEnvironmentSites as normalizeSites, valueOriginAt } from "@lando/sdk/landofile";
import { ConfigLintRule, ToolingEnvironment, type ValidationIssuePath } from "@lando/sdk/schema";
import { Result, Schema, SchemaIssue } from "effect";
import type { LoadFailureRecorder } from "./load-failures.ts";
import type { PreparedOverlay } from "./pipeline/prepare.ts";
import type { SourceDocument } from "./provenance.ts";
import { issueCoordinates } from "./source-coordinates.ts";
import { landofileIssuesFromSchema } from "./validation-suggestions.ts";

type EnvironmentOverlay = PreparedOverlay & {
  readonly recorder?: LoadFailureRecorder | undefined;
  readonly documents?: readonly SourceDocument[];
};

const assignmentLocation = (input: EnvironmentOverlay, path: ValidationIssuePath) => {
  const source = valueOriginAt(input.origins, path).source;
  return input.documents === undefined
    ? { path, source }
    : { path: source.path, source, ...issueCoordinates(source, input.documents) };
};

export const normalizeEnvironmentSites = (input: EnvironmentOverlay) =>
  normalizeSites(input, ({ value, path, origins, environment, invalid }) => {
    // One canonical environment diagnostic per list; only the invalid entries stop later
    // load work, so valid siblings still report their own independent failures.
    const canonical = environment && canonicalEnvironmentError(input, value, path, origins.source.file);
    const field = environment ? "environment" : path[2] === "labels" ? "labels" : "build.args";
    const message =
      field === "labels"
        ? "Use a label name or a nonreserved KEY=value entry."
        : `Each ${field} list entry must use KEY=value with a nonempty, nonreserved name.`;
    for (const index of invalid) {
      const origin = origins.children.get(index) ?? origins;
      const error =
        canonical ||
        new LandofileValidationError({
          file: origin.source.file,
          message,
          issues: [
            {
              ...assignmentLocation(input, [...path, index]),
              message,
            },
          ],
          remediation: `Use KEY=value entries or a mapping for ${field}.`,
        });
      if (input.recorder === undefined) throw error;
      if (input.recorder.failures.includes(error)) input.recorder.block(origin.source);
      else
        input.recorder.record(error, {
          kind: "local",
          source: origin.source,
          normalizedContainer: origins.source,
        });
    }
  });

const canonicalEnvironmentError = (
  input: EnvironmentOverlay,
  value: readonly unknown[],
  path: ValidationIssuePath,
  file: string,
): LandofileValidationError | false => {
  const decoded = Schema.decodeUnknownResult(ToolingEnvironment)(value, {
    errors: "all",
    onExcessProperty: "error",
  });
  if (Result.isSuccess(decoded)) return false;
  return new LandofileValidationError({
    file,
    message: "Environment list entries require a nonreserved KEY=value.",
    issues: landofileIssuesFromSchema(new SchemaIssue.Pointer(path, decoded.failure.issue), input.value).map(
      (issue) => ({
        ...issue,
        rule: ConfigLintRule.LandofileValidation,
        ...assignmentLocation(input, issue.path),
      }),
    ),
    remediation: "Use KEY=value entries or an environment mapping.",
  });
};
