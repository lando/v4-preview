import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { emitLandofileYamlEither } from "@lando/sdk/landofile";
import { type ValidationIssue, validationIssue } from "@lando/sdk/schema";
import { Predicate, Result, Schema } from "effect";
import { type ValueType, parseTypedValue } from "./value-parse";

export type { ValueType } from "./value-parse";

export const parseConfigValue = (
  raw: string,
  type: ValueType,
  file: string,
): Result.Result<unknown, LandofileWriteValidationError> => {
  const parsed = parseTypedValue(raw, type);
  if (Result.isFailure(parsed)) {
    return Result.fail(
      new LandofileWriteValidationError({
        message: parsed.failure.message,
        file,
        issues: [validationIssue([], parsed.failure.message)],
        remediation: `Provide a valid \`${type}\` value, or choose a different \`--type\`.`,
      }),
    );
  }
  return Result.succeed(parsed.success);
};

export const writeValidationErrorFromIssues = (input: {
  readonly file: string;
  readonly issues: readonly ValidationIssue[];
  readonly path?: string;
  readonly remediation?: string;
}): LandofileWriteValidationError =>
  new LandofileWriteValidationError({
    message: `The resulting config failed validation for ${input.file}.`,
    file: input.file,
    ...(input.path === undefined ? {} : { path: input.path }),
    issues: input.issues,
    remediation:
      input.remediation ?? "Fix the reported issue(s), then retry the write. The file was left unchanged.",
  });

export const emitConfigYaml = (input: {
  readonly file: string;
  readonly value: unknown;
  readonly path?: string;
}): Result.Result<string, LandofileWriteValidationError> => {
  if (!Predicate.isObject(input.value)) {
    return Result.fail(
      writeValidationErrorFromIssues({
        file: input.file,
        issues: [validationIssue([], "The resulting config root must be a YAML map.")],
        ...(input.path === undefined ? {} : { path: input.path }),
      }),
    );
  }
  const emitted = emitLandofileYamlEither(input.value);
  if (Result.isSuccess(emitted)) return Result.succeed(emitted.success);
  return Result.fail(
    writeValidationErrorFromIssues({
      file: input.file,
      issues: [validationIssue([], emitted.failure.message)],
      ...(input.path === undefined ? {} : { path: input.path }),
    }),
  );
};

export const ConfigWriteResultFields = {
  subcommand: Schema.optionalKey(Schema.String),
  key: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.Unknown),
  path: Schema.optionalKey(Schema.String),
  changed: Schema.optionalKey(Schema.Boolean),
  dryRun: Schema.optionalKey(Schema.Boolean),
  valid: Schema.optionalKey(Schema.Boolean),
  issues: Schema.optionalKey(Schema.Array(Schema.String)),
  filePath: Schema.optionalKey(Schema.String),
} as const;
