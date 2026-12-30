import type { CommandTrace, CommandWarning, DeprecationUse } from "@lando/sdk/schema";
import { CommandResultEnvelope } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { Effect, Predicate, Schema } from "effect";
import { JsonProjectionError } from "../errors/command.ts";
import { internalErrorRemediation } from "./diagnostic.ts";
import type { ProjectedFailure } from "./failure.ts";
import { applyProjectResultKeys } from "./project-result.ts";
import { projectCommandDiagnostic } from "./tooling-diagnostic.ts";

export type CommandResultOutcome<A = unknown> =
  | { readonly _tag: "success"; readonly value: A }
  | (ProjectedFailure & { readonly _tag: "failure"; readonly value?: A });

/** Serializations of the one command result envelope. Stream frames stay JSON. */
export type CommandResultEnvelopeFormat = "json" | "yaml";

export interface CommandEnvelopeOptions {
  readonly command: string;
  readonly resultSchema: Schema.Codec<unknown, unknown>;
  readonly outcome: CommandResultOutcome;
  readonly output?: import("../schema/machine-output.ts").CommandOutput;
  readonly redactor: Redactor;
  readonly warnings?: ReadonlyArray<CommandWarning>;
  readonly deprecations?: ReadonlyArray<DeprecationUse>;
  readonly projectResultKeys?: readonly string[];
  /** Optional command-invocation timing tree when tracing is enabled. */
  readonly trace?: CommandTrace;
  /** Envelope serialization. Defaults to `json`; the frame encoders ignore it. */
  readonly format?: CommandResultEnvelopeFormat;
}

const encodeResult = (schema: Schema.Codec<unknown, unknown>, value: unknown) =>
  Effect.try({
    try: () => {
      const encoded = Schema.encodeSync(schema)(value as never);
      // Command implementations may carry this private field so the output
      // boundary can redact their data. It is never part of a public result.
      if (
        encoded === null ||
        typeof encoded !== "object" ||
        Array.isArray(encoded) ||
        !Object.hasOwn(encoded, "redactionTokens")
      )
        return encoded;
      const { redactionTokens: _redactionTokens, ...result } = encoded as Record<string, unknown>;
      return result;
    },
    catch: (error) => error,
  });

const projectFailure = (outcome: ProjectedFailure, redactor: Redactor) => {
  const diagnostic = projectCommandDiagnostic(outcome.error, redactor);
  const existing = diagnostic.context;
  const { failureContext, workspaceReceipt } = outcome;
  const context =
    failureContext === undefined && workspaceReceipt === undefined
      ? undefined
      : {
          ...(Predicate.isObjectOrArray(existing) && !Array.isArray(existing) ? existing : {}),
          ...failureContext,
          ...(workspaceReceipt === undefined ? {} : { receipt: workspaceReceipt }),
        };
  return {
    ...diagnostic,
    ...(context === undefined ? {} : { context }),
    ...(outcome.additionalErrors.length
      ? {
          additionalErrors: outcome.additionalErrors.map(({ role, error }) => ({
            ...projectCommandDiagnostic(error, redactor, role),
            role,
          })),
        }
      : {}),
  };
};

export const encodeCommandEnvelope = Effect.fnUntraced(function* (
  options: CommandEnvelopeOptions,
): Effect.fn.Return<typeof CommandResultEnvelope.Encoded, unknown> {
  const base = {
    apiVersion: "v4" as const,
    command: options.command,
    warnings: [...(options.warnings ?? [])],
    deprecations: [...(options.deprecations ?? [])],
    ...(options.trace === undefined ? {} : { trace: options.trace }),
    ...(options.output === undefined ? {} : { output: options.output }),
  };
  const envelope =
    options.outcome._tag === "success"
      ? {
          ...base,
          ok: true,
          result: yield* Effect.flatMap(
            encodeResult(options.resultSchema, options.outcome.value),
            (encoded) =>
              Effect.try({
                try: () => applyProjectResultKeys(options.resultSchema, encoded, options.projectResultKeys),
                catch: (error) => error,
              }),
          ),
        }
      : {
          ...base,
          ok: false,
          ...(Object.hasOwn(options.outcome, "value")
            ? {
                result: yield* Effect.flatMap(
                  encodeResult(options.resultSchema, options.outcome.value),
                  (encoded) =>
                    Effect.try({
                      try: () =>
                        applyProjectResultKeys(options.resultSchema, encoded, options.projectResultKeys),
                      catch: (error) => error,
                    }),
                ),
              }
            : {}),
          error: projectFailure(options.outcome, options.redactor),
        };
  return Schema.encodeSync(CommandResultEnvelope)(envelope as never);
});

export const fallbackEnvelope = ({
  command,
  trace,
  warnings,
}: CommandEnvelopeOptions): typeof CommandResultEnvelope.Encoded => ({
  apiVersion: "v4",
  command,
  ok: false,
  error: {
    _tag: "CommandResultEncodeError",
    message: "Failed to encode command result.",
    remediation: internalErrorRemediation,
  },
  warnings: warnings ?? [],
  deprecations: [],
  ...(trace === undefined ? {} : { trace }),
});

export function buildCommandResultEnvelope(
  options: CommandEnvelopeOptions & { readonly projectResultKeys?: undefined },
): Effect.Effect<CommandResultEnvelope>;
export function buildCommandResultEnvelope(
  options: CommandEnvelopeOptions,
): Effect.Effect<CommandResultEnvelope, JsonProjectionError>;
export function buildCommandResultEnvelope(
  options: CommandEnvelopeOptions,
): Effect.Effect<CommandResultEnvelope, JsonProjectionError> {
  return encodeCommandEnvelope(options).pipe(
    Effect.map(Schema.decodeSync(CommandResultEnvelope)),
    Effect.catch((error) =>
      error instanceof JsonProjectionError
        ? Effect.fail(error)
        : Effect.succeed(Schema.decodeSync(CommandResultEnvelope)(fallbackEnvelope(options))),
    ),
  );
}
