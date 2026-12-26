import { mapFailures } from "@lando/sdk/command-result";
import { ManagedFileError } from "@lando/sdk/errors";
import { LandofileEmitError, emitLandofileYaml, parseLandofile } from "@lando/sdk/landofile";
import type { FileFormat } from "@lando/sdk/schema";
import { Effect, Predicate } from "effect";
import { visit } from "jsonc-parser";

export type ManagedFileOperation = "plan" | "apply" | "remove";

export interface CodecOptions {
  readonly operation?: ManagedFileOperation;
}

export interface DecodeOptions {
  /** Refuse JSON whose members or number tokens would change on re-encoding. */
  readonly losslessJson?: boolean;
  readonly operation?: ManagedFileOperation;
}

const fail = (
  reason: ManagedFileError["reason"],
  operation: ManagedFileOperation,
  detail: { readonly remediation: string; readonly cause?: unknown },
): Effect.Effect<never, ManagedFileError> =>
  Effect.fail(
    new ManagedFileError({
      reason,
      operation,
      remediation: detail.remediation,
      ...(detail.cause === undefined ? {} : { cause: detail.cause }),
    }),
  );

// Shared by encode + decode so POSIX env keys and phpdotenv-compatible literal
// values round-trip cleanly without interpolation.
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const ENV_BARE_VALUE_PATTERN = /^[A-Za-z0-9_@%+=:,./-]+$/u;

const quoteEnvValue = (value: string): string => {
  if (value === "") return '""';
  if (ENV_BARE_VALUE_PATTERN.test(value)) return value;
  if (!value.includes("'") && !value.includes("\n") && !value.includes("\r")) return `'${value}'`;
  const escaped = value
    .replace(/\\/gu, "\\\\")
    .replace(/"/gu, '\\"')
    .replace(/\$/gu, "\\$")
    .replace(/\n/gu, "\\n")
    .replace(/\r/gu, "\\r")
    .replace(/\t/gu, "\\t");
  return `"${escaped}"`;
};

const encodeEnv = (
  value: unknown,
  operation: ManagedFileOperation,
): Effect.Effect<string, ManagedFileError> => {
  if (!Predicate.isObject(value)) {
    return fail("format", operation, { remediation: "`env` content must be a key/value object." });
  }
  const lines: string[] = [];
  for (const [key, raw] of Object.entries(value)) {
    if (!ENV_KEY_PATTERN.test(key)) {
      return fail("format", operation, {
        remediation: `\`env\` key "${key}" must be a POSIX environment-variable name ([A-Za-z_][A-Za-z0-9_]*).`,
      });
    }
    if (raw === null || raw === undefined || typeof raw === "object") {
      return fail("format", operation, {
        remediation: `\`env\` value for "${key}" must be a string, number, or boolean.`,
      });
    }
    lines.push(`${key}=${quoteEnvValue(String(raw))}`);
  }
  lines.push("");
  return Effect.succeed(lines.join("\n"));
};

const DOUBLE_QUOTED_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\",
  '"': '"',
  $: "$",
  n: "\n",
  r: "\r",
  t: "\t",
};

const unquoteEnvValue = (raw: string): string => {
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\(.)/gu, (_, char: string) => DOUBLE_QUOTED_ESCAPES[char] ?? char);
  }
  return raw;
};

const decodeEnv = (text: string): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq);
    if (!ENV_KEY_PATTERN.test(key)) continue;
    result[key] = unquoteEnvValue(line.slice(eq + 1));
  }
  return result;
};

type JsonMergeProblem =
  | { readonly kind: "duplicate"; readonly line: number; readonly path: readonly (string | number)[] }
  | { readonly kind: "number" | "syntax"; readonly line: number };

/** Why JSON cannot be the basis of an additive edit, and on which line. It carries no value from the file. */
export class JsonMergeError extends SyntaxError {
  override readonly name = "JsonMergeError";
  constructor(readonly problem: JsonMergeProblem) {
    super(`${problem.kind} on line ${problem.line}`);
  }
}

// JSON.parse silently collapses duplicate keys and rounds numbers. Inspect the
// original tokens before using its result as the basis for an additive edit.
const checkJsonForMerge = (text: string): void => {
  const objects: Set<string>[] = [];
  visit(
    text,
    {
      onObjectBegin: () => {
        objects.push(new Set());
      },
      onObjectEnd: () => {
        objects.pop();
      },
      onObjectProperty: (key, _offset, _length, line, _column, path) => {
        const members = objects.at(-1);
        if (!members || members.has(key))
          throw new JsonMergeError({ kind: "duplicate", line: line + 1, path: [...path(), key] });
        members.add(key);
      },
      onLiteralValue: (value, offset, length, line) => {
        if (typeof value === "number" && JSON.stringify(value) !== text.slice(offset, offset + length)) {
          throw new JsonMergeError({ kind: "number", line: line + 1 });
        }
      },
      onError: (_code, _offset, _length, line) => {
        throw new JsonMergeError({ kind: "syntax", line: line + 1 });
      },
    },
    { disallowComments: true, allowTrailingComma: false },
  );
};

/** Encode structured or verbatim content for a supported {@link FileFormat}. */
export const encode = (
  format: FileFormat,
  value: unknown,
  opts: CodecOptions = {},
): Effect.Effect<string, ManagedFileError> => {
  const operation = opts.operation ?? "apply";
  switch (format) {
    case "text":
    case "javascript":
    case "typescript":
      return typeof value === "string"
        ? Effect.succeed(value)
        : fail("format", operation, { remediation: `\`${format}\` content must be a string.` });
    case "json":
      return Effect.try({
        try: () => `${JSON.stringify(value, null, 2)}\n`,
        catch: (cause) =>
          new ManagedFileError({
            reason: "format",
            operation,
            cause,
            remediation: "Provide JSON-serializable content for the managed file.",
          }),
      });
    case "env":
      return encodeEnv(value, operation);
    case "yaml":
    case "landofile":
      if (!Predicate.isObject(value)) {
        return fail("format", operation, { remediation: `\`${format}\` content must be an object.` });
      }
      return Effect.try({
        try: () => emitLandofileYaml(value),
        catch: (cause) =>
          new ManagedFileError({
            reason: "format",
            operation,
            ...(cause instanceof LandofileEmitError
              ? { remediation: cause.message }
              : { remediation: "Correct the structured content so it can be emitted as Landofile YAML." }),
            cause,
          }),
      });
    default: {
      const unreachable: never = format;
      return unreachable;
    }
  }
};

/** Decode existing on-disk content of a supported {@link FileFormat}. */
export const decode = (
  format: FileFormat,
  text: string,
  opts: DecodeOptions = {},
): Effect.Effect<unknown, ManagedFileError> => {
  const operation = opts.operation ?? "plan";
  switch (format) {
    case "text":
    case "javascript":
    case "typescript":
      return Effect.succeed(text);
    case "json":
      return Effect.try({
        try: () => {
          if (opts.losslessJson) checkJsonForMerge(text);
          return JSON.parse(text) as unknown;
        },
        catch: (cause) =>
          new ManagedFileError({
            reason: "decode",
            operation,
            cause,
            remediation: "Fix the on-disk JSON so it parses, then retry the managed-file operation.",
          }),
      });
    case "env":
      return Effect.succeed(decodeEnv(text));
    case "yaml":
    case "landofile":
      return parseLandofile({ file: `<managed-file:${format}>`, content: text, cwd: "." }).pipe(
        mapFailures(
          (cause) =>
            new ManagedFileError({
              reason: "decode",
              operation,
              cause,
              remediation:
                "Fix the on-disk YAML/Landofile so it parses, then retry the managed-file operation.",
            }),
        ),
      );
    default: {
      const unreachable: never = format;
      return unreachable;
    }
  }
};
