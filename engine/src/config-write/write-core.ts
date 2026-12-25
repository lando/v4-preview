import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { type ValidationIssue, validationIssue } from "@lando/sdk/schema";
import { Result } from "effect";
import { type ValueType, parseTypedValue } from "./value-parse";

export type { ValueType } from "./value-parse";

export const parseConfigValue = (
  raw: string,
  type: ValueType,
  file: string,
  options?: { readonly redactValue?: boolean },
): Result.Result<unknown, LandofileWriteValidationError> => {
  const parsed = parseTypedValue(raw, type, options);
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
