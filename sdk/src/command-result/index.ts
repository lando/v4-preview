import type { CommandResultEnvelope } from "@lando/sdk/schema";
import { Effect } from "effect";
import { JsonProjectionError } from "../errors/command.ts";
import { emitYamlDocument } from "../yaml/document.ts";
import { YamlEmitError } from "../yaml/error.ts";
import { toWellFormedUtf16 } from "../yaml/scalar-codec.ts";
import {
  type CommandEnvelopeOptions,
  encodeCommandEnvelope,
  fallbackEnvelope,
  hasProjectableResult,
  projectMaskedResult,
  validateProjectResultKeys,
} from "./envelope.ts";
import { projectStreamResultFrame } from "./frames.ts";
import { commandResultEnvelopePolicy } from "./output-policies.ts";
import { canonicalRedactedValue } from "./redacted-json.ts";
import { type WarningBoundaryOptions, finishCommandWarnings } from "./warnings.ts";

export { SchemaDeclarationInputAnnotationId } from "../schema/map-input.ts";
export { maskedSelections, selectedValue } from "../schema/masked-value.ts";
export {
  type CompletedCommandResult,
  commandCompletionFromExitCode,
  resolveCommandCompletion,
} from "./completion.ts";
export {
  causePublishRefusal,
  causeRemediation,
  internalErrorRemediation,
  normalizeDefect,
  taggedErrorJson,
} from "./diagnostic.ts";
export {
  type CommandResultEnvelopeFormat,
  type CommandResultOutcome,
  buildCommandResultEnvelope,
} from "./envelope.ts";
export {
  ConvertedDefectAnnotation,
  type FailureOutcome,
  FailureRoleAnnotation,
  type ProjectedFailure,
  annotateFailureContext,
  annotateFailureRole,
  annotateWorkspaceReceipt,
  commandFailureCause,
  failureDefectCause,
  failureOutcomeFromCause,
  mapDefectCause,
  mapFailureCause,
  mapFailures,
  mapStreamCause,
  mapStreamFailures,
  mergeFailure,
  orDieWithRole,
  primaryFailureReason,
  raceJoined,
  unscopedFailureReason,
  withDeadline,
} from "./failure.ts";
export {
  type EncodeStreamChunkFrameOptions,
  type EncodeStreamEventFrameOptions,
  encodeStreamEventFrame,
  encodeStreamStderrFrame,
  encodeStreamStdoutFrame,
  identityRedactor,
} from "./frames.ts";
export { commandResultEnvelopePolicy } from "./output-policies.ts";
export { listSelectableResultKeys, projectEncodedResult } from "./project-result.ts";
export {
  DATABASE_NEXT_STEP_CONTEXT_KEY,
  STORAGE_PRUNE_CONTEXT_KEYS,
  STORAGE_RESET_CONTEXT_KEYS,
  storagePruneRetryRemediation,
  storageResetStartRemediation,
  storageWorkRecovery,
} from "./storage-recovery.ts";
export {
  type StructuralRedactionInput,
  type StructuralRedactionNode,
  type StructuralRedactionSide,
  redactValueWithPolicy,
  structuralRedaction,
} from "./structural-redaction.ts";
export {
  type ToolingDiagnostic,
  boundedDiagnosticSummary,
  projectCommandDiagnostic,
  projectEventStepRefusal,
  projectToolingDiagnostic,
} from "./tooling-diagnostic.ts";
export {
  COMMAND_WARNING_OMITTED_CODE,
  MAX_COMMAND_WARNINGS,
  MAX_COMMAND_WARNING_BYTES,
  commandWarningOmission,
  fitCommandWarnings,
} from "./warnings.ts";

export interface EncodeCommandResultOptions extends CommandEnvelopeOptions, WarningBoundaryOptions {}

const encodeEnvelopeLine = (
  value: typeof CommandResultEnvelope.Encoded,
  options: EncodeCommandResultOptions,
): string => {
  // Mask the whole envelope first, then pick any projected keys out of the
  // masked document; the projection is not masked a second time.
  validateProjectResultKeys(options, value.result);
  const masked = canonicalRedactedValue(
    value,
    options.redactor,
    commandResultEnvelopePolicy(options.resultSchema),
  ) as typeof CommandResultEnvelope.Encoded;
  const projected = hasProjectableResult(options)
    ? { ...masked, result: projectMaskedResult(options, masked.result) }
    : masked;
  const model = finishCommandWarnings(projected, options);
  if (options.format !== "yaml") return JSON.stringify(model);
  const yaml = emitYamlDocument(model);
  return yaml.endsWith("\n") ? yaml.slice(0, -1) : yaml;
};

export const encodeCommandResult = (
  options: EncodeCommandResultOptions,
): Effect.Effect<string, JsonProjectionError> =>
  encodeCommandEnvelope(options).pipe(
    Effect.flatMap((envelope) =>
      Effect.try({ try: () => encodeEnvelopeLine(envelope, options), catch: (error) => error }),
    ),
    Effect.catch((error) => {
      if (error instanceof JsonProjectionError) return Effect.fail(error);
      const fallback = fallbackEnvelope(options);
      const { projectResultKeys: _projectResultKeys, ...fallbackOptions } = options;
      const yamlFailure = (failure: YamlEmitError) => ({
        _tag: "CommandResultEncodeError",
        message: failure.message,
        remediation: "Use --format=json or correct the result data.",
      });
      try {
        return Effect.succeed(
          encodeEnvelopeLine(
            error instanceof YamlEmitError ? { ...fallback, error: yamlFailure(error) } : fallback,
            fallbackOptions,
          ),
        );
      } catch (fallbackError) {
        if (!(fallbackError instanceof YamlEmitError)) throw fallbackError;
        // A malformed warning or trace may make even the fallback unencodable.
        const { trace: _trace, ...safeFallback } = fallback;
        return Effect.succeed(
          encodeEnvelopeLine(
            {
              ...safeFallback,
              command: toWellFormedUtf16(options.command),
              warnings: [],
              error: yamlFailure(fallbackError),
            },
            {
              ...fallbackOptions,
              omitted: (options.omitted ?? 0) + (options.warnings?.length ?? 0),
            },
          ),
        );
      }
    }),
  );

export const encodeStreamResultFrame = (
  options: EncodeCommandResultOptions,
): Effect.Effect<string, JsonProjectionError> =>
  encodeCommandEnvelope(options).pipe(
    Effect.flatMap((envelope) =>
      Effect.try({
        try: () => validateProjectResultKeys(options, envelope.result),
        catch: (error) => error,
      }).pipe(Effect.as({ envelope, projectable: hasProjectableResult(options) })),
    ),
    Effect.catch((error) =>
      error instanceof JsonProjectionError
        ? Effect.fail(error)
        : Effect.succeed({ envelope: fallbackEnvelope(options), projectable: false }),
    ),
    Effect.flatMap(({ envelope, projectable }) =>
      // The frame mask runs on the whole envelope; projected keys are picked
      // out of the masked result afterwards and are not masked a second time.
      projectStreamResultFrame(envelope, options.redactor, options.resultSchema).pipe(
        Effect.map((model) => ({ model, projectable })),
      ),
    ),
    Effect.flatMap(({ model, projectable }) =>
      Effect.try({
        try: (): string => {
          if (model._tag === "result") {
            const envelope = projectable
              ? { ...model.envelope, result: projectMaskedResult(options, model.envelope.result) }
              : model.envelope;
            return JSON.stringify({ ...model, envelope: finishCommandWarnings(envelope, options) });
          }
          // The terminal encode-error event has no envelope and no frame follows it. Count every
          // unavailable warning rather than attempting to serialize any part of the failed input again.
          const { warnings } = finishCommandWarnings(
            { warnings: [] },
            {
              ...options,
              omitted: (options.omitted ?? 0) + (options.warnings?.length ?? 0),
            },
          );
          if (model._tag === "event" && warnings.length > 0) {
            return JSON.stringify({
              ...model,
              payload: Object.assign({}, model.payload, { warnings }),
            });
          }
          return JSON.stringify(model);
        },
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) =>
          error instanceof JsonProjectionError ? Effect.fail(error) : Effect.die(error),
        ),
      ),
    ),
  );
