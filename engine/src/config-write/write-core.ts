import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { emitLandofileYamlEither } from "@lando/sdk/landofile";
import {
  type ValidationIssue,
  type ValidationIssuePath,
  formatValidationIssuePath,
  parseConfigSelector,
  validationIssue,
} from "@lando/sdk/schema";
import { Predicate, Result, Schema } from "effect";
import { type SegmentMismatch, indexPastEnd, resolveSelector, segmentMismatch } from "./dot-path";
import { type ValueType, parseTypedValue } from "./value-parse";

export type { ValueType } from "./value-parse";

const pathRemediation =
  'Use dots for bare keys, `[n]` for array indices, `["key.with.dots"]` for literal keys, and a final `[+]` in `set` to append a list entry.';

const malformedPath = (key: string, file: string, issue: string) =>
  Result.fail(
    new LandofileWriteValidationError({
      message: `\`${key}\` is not a valid config path.`,
      file,
      path: key,
      issues: [validationIssue([], issue)],
      remediation: pathRemediation,
    }),
  );

/**
 * The selector's segments before any document resolves them. Only `set` accepts `[+]`, and only as the
 * final segment; its path then names the list it appends to.
 */
export const parseConfigPath = (
  key: string,
  file: string,
  verb: "set" | "address" = "address",
): Result.Result<ValidationIssuePath, LandofileWriteValidationError> => {
  const selector = key === "" ? undefined : parseConfigSelector(key);
  if (selector === undefined) return malformedPath(key, file, `Malformed path: \`${key}\``);
  const append = selector.findIndex((segment) => segment._tag === "Append");
  if (append !== -1 && (verb !== "set" || append !== selector.length - 1))
    return malformedPath(
      key,
      file,
      "`[+]` appends a list entry and is valid only as the last segment of a `set` selector.",
    );
  return Result.succeed(
    selector.flatMap((segment): ReadonlyArray<string | number> => {
      switch (segment._tag) {
        case "Key":
          return [segment.key];
        case "Index":
          return [segment.index];
        case "Append":
          return [];
        default:
          return segment satisfies never;
      }
    }),
  );
};

const mismatchRefusal = (
  mismatch: SegmentMismatch,
  parent: ValidationIssuePath,
): { readonly met: string; readonly by: string; readonly expected: string; readonly remediation: string } => {
  switch (mismatch.met) {
    case "list":
      return {
        met: "a list",
        by: "key",
        expected: "Expected a list index.",
        remediation: `Address list items by index, for example \`${formatValidationIssuePath([...parent, 0])}\`.`,
      };
    case "map":
      return {
        met: "a map",
        by: "index",
        expected: "Expected a map key.",
        remediation: `Address map entries by key, for example \`${formatValidationIssuePath([...parent, "NAME"])}\`.`,
      };
    case "scalar": {
      const container = mismatch.by === "key" ? "map" : "list";
      return {
        met: `a ${mismatch.scalar}`,
        by: mismatch.by,
        expected: `Expected a ${container}.`,
        remediation: `Set \`${formatValidationIssuePath(parent)}\` itself to replace the ${mismatch.scalar} with a ${container}.`,
      };
    }
  }
};

/** The selector's segments for this document; a segment cannot change the kind of an existing value it meets. */
export const resolveConfigPath = (
  tree: unknown,
  key: string,
  file: string,
): Result.Result<ValidationIssuePath, LandofileWriteValidationError> => {
  const path = resolveSelector(tree, key);
  if (path === undefined) return parseConfigPath(key, file);
  const mismatch = segmentMismatch(tree, path);
  if (mismatch === undefined) return Result.succeed(path);
  const parent = path.slice(0, mismatch.position);
  const refusal = mismatchRefusal(mismatch, parent);
  const named = parent.length === 0 ? "The config root" : `\`${formatValidationIssuePath(parent)}\``;
  return Result.fail(
    new LandofileWriteValidationError({
      message: `${named} is ${refusal.met}, so \`${key}\` cannot address it by ${refusal.by}.`,
      file,
      path: key,
      issues: [validationIssue(path.slice(0, mismatch.position + 1), refusal.expected)],
      remediation: refusal.remediation,
    }),
  );
};

/** {@link resolveConfigPath} for a `set`: an index may append at the end of a list, never past it. */
export const resolveSetPath = (
  tree: unknown,
  key: string,
  file: string,
): Result.Result<ValidationIssuePath, LandofileWriteValidationError> =>
  Result.flatMap(resolveConfigPath(tree, key, file), (path) => {
    const past = indexPastEnd(tree, path);
    if (past === undefined) return Result.succeed(path);
    const list = formatValidationIssuePath(path.slice(0, past.position));
    const entries = past.length === 1 ? "1 entry" : `${past.length} entries`;
    const append = `\`${list}[+]\` or \`${list}[${past.length}]\``;
    return Result.fail(
      new LandofileWriteValidationError({
        message: `\`${list}\` has ${entries}, so \`${key}\` would leave a gap in the list.`,
        file,
        path: key,
        issues: [
          {
            ...validationIssue(
              path.slice(0, past.position + 1),
              `Index ${path[past.position]} is past the end of the list (${entries}).`,
              `Append with \`${list}[+]\`.`,
            ),
            reason: "index-past-end",
          },
        ],
        remediation: `${past.length === 0 ? "Append" : `Address an existing entry (\`[0]\` to \`[${past.length - 1}]\`), or append`} one entry with ${append}. The file was left unchanged.`,
      }),
    );
  });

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
