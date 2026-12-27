import { LandofileValidationError } from "@lando/sdk/errors";
import {
  isPlainRecord,
  normalizeEnvironmentSites as normalizeSites,
  valueOriginAt,
} from "@lando/sdk/landofile";
import { ToolingEnvironment, type ValidationIssuePath } from "@lando/sdk/schema";
import { Effect, Result, Schema, SchemaIssue } from "effect";
import type { LoadFailureRecorder } from "./load-failures.ts";
import type { PreparedOverlay } from "./pipeline/prepare.ts";
import type { AuthoredDocument, SourceDocument } from "./provenance.ts";
import { issueCoordinates } from "./source-coordinates.ts";
import { landofileIssuesFromSchema } from "./validation-suggestions.ts";

type EnvironmentOverlay = PreparedOverlay & {
  readonly recorder?: LoadFailureRecorder | undefined;
  readonly documents: readonly SourceDocument[];
};

const assignmentLocation = (input: EnvironmentOverlay, path: ValidationIssuePath) => {
  const source = valueOriginAt(input.origins, path).source;
  return { path: source.path, source, ...issueCoordinates(source, input.documents) };
};

/** Rebase assignment destinations before a layer can displace another layer's names. */
export const normalizeDocumentAssignments = (document: AuthoredDocument, recorder?: LoadFailureRecorder) =>
  Effect.try({
    try: (): AuthoredDocument => {
      const { value, origins } = normalizeEnvironmentSites({
        value: document.value,
        origins: document.provenance.origins,
        documents: document.provenance.documents,
        recorder,
      });
      if (value === document.value || !isPlainRecord(value)) return document;
      return { value, provenance: { ...document.provenance, origins } };
    },
    catch: (cause) => {
      if (cause instanceof LandofileValidationError) return cause;
      throw cause;
    },
  });

export const normalizeEnvironmentSites = (input: EnvironmentOverlay) =>
  normalizeSites(input, ({ value, path, origins, environment, invalid }) => {
    // One canonical environment diagnostic per list; only the invalid entries stop later
    // load work, so valid siblings still report their own independent failures.
    const canonical = environment && canonicalEnvironmentError(input, value, path, origins.source.file);
    for (const index of invalid) {
      const origin = origins.children.get(index) ?? origins;
      const error =
        canonical ||
        new LandofileValidationError({
          file: origin.source.file,
          message: "Environment list entries require a nonreserved KEY=value.",
          issues: [
            {
              ...assignmentLocation(input, [...path, index]),
              message: "Expected a nonreserved KEY=value.",
            },
          ],
          remediation: "Use KEY=value entries or an environment mapping.",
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
        rule: "landofile.validation" as const,
        ...assignmentLocation(input, issue.path),
      }),
    ),
    remediation: "Use KEY=value entries or an environment mapping.",
  });
};
