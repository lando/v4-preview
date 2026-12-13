import { mapFailures } from "@lando/sdk/command-result";

// Keep codecs pure and dependency-light; filesystem access and atomic writes
// belong to callers.

import { ManagedFileError } from "@lando/sdk/errors";
import { LandofileEmitError, emitLandofileYaml, parseLandofile } from "@lando/sdk/landofile";
import type { FileFormat } from "@lando/sdk/schema";
import { Effect, Predicate } from "effect";
import { visit } from "jsonc-parser";

/** The `ManagedFileService` operation a codec call is serving, used only to tag errors. */
export type ManagedFileOperation = "plan" | "apply" | "remove" | "status" | "adopt" | "release";

/** Options for {@link encode}. */
export interface EncodeOptions {
  /** Operation tag attached to any raised {@link ManagedFileError}. Defaults to `apply`. */
  readonly operation?: ManagedFileOperation;
}

/** Options for {@link decode}. */
export interface DecodeOptions {
  /** Refuse JSON whose members or number tokens would change on re-encoding. */
  readonly losslessJson?: boolean;
  /** Operation tag attached to any raised {@link ManagedFileError}. Defaults to `plan`. */
  readonly operation?: ManagedFileOperation;
}

/** Options for {@link mergeManaged}. */
export interface MergeOptions {
  /** Operation tag attached to any raised {@link ManagedFileError}. Defaults to `apply`. */
  readonly operation?: ManagedFileOperation;
}

const KEYS_MODE_UNSUPPORTED = "Structured keys-mode merge is not supported. Use `file` or `block` mode.";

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

// Shared by encode + decode so the env round-trip stays consistent: POSIX
// env-var names. Keys outside this set cannot decode, so encode rejects them.
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;

// A bare value is one phpdotenv reads back unchanged: no whitespace, quote, `#`,
// `$`, backslash, or escape sequence. Everything else is quoted.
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
  const lines: Array<string> = [];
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

/**
 * Encode a value for the declared {@link FileFormat}. `text`/`javascript`/
 * `typescript` are written verbatim, `json` is pretty-printed, `env` becomes
 * `KEY=value` lines, and `yaml`/`landofile` delegate to the canonical
 * `@lando/sdk/landofile` serializer. `toml`/`ini` are reserved and fail with
 * `reason: "format"` because they are not implemented.
 */
export const encode = (
  format: FileFormat,
  value: unknown,
  opts: EncodeOptions = {},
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
        return fail("format", operation, {
          remediation: `\`${format}\` content must be an object.`,
        });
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
    case "toml":
    case "ini":
      return fail("format", operation, {
        remediation: `\`${format}\` encoding is not supported. Use \`json\`, \`yaml\`, \`env\`, or \`text\`.`,
      });
  }
};

// JSON.parse silently collapses duplicate keys and rounds numbers. Inspect the
// original tokens before using its result as the basis for an additive edit.
function checkJsonForMerge(text: string) {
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
      onObjectProperty: (key) => {
        const members = objects.at(-1);
        if (!members || members.has(key)) throw new SyntaxError("Duplicate JSON member.");
        members.add(key);
      },
      onLiteralValue: (value, offset, length) => {
        if (typeof value === "number" && JSON.stringify(value) !== text.slice(offset, offset + length))
          throw new SyntaxError("JSON number cannot be rewritten verbatim.");
      },
      onError: () => {
        throw new SyntaxError("Invalid JSON.");
      },
    },
    { disallowComments: true, allowTrailingComma: false },
  );
}

/**
 * Decode existing on-disk content of the declared {@link FileFormat} back to a
 * structured value. `text`/`javascript`/`typescript` are returned verbatim,
 * `json` is parsed, `env` is read into a string map, and `yaml`/`landofile`
 * delegate to the canonical `@lando/sdk/landofile` parser. `toml`/`ini` are
 * reserved and not implemented.
 */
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
    case "toml":
    case "ini":
      return fail("format", operation, {
        remediation: `\`${format}\` decoding is not supported. Use \`json\`, \`yaml\`, \`env\`, or \`text\`.`,
      });
  }
};

/**
 * Merge an owned structured subtree into existing content (keys mode).
 * Not implemented: every format fails with `reason: "format"` and the
 * established remediation so callers get a clear error instead of a no-op.
 */
export const mergeManaged = (
  _format: FileFormat,
  _existing: unknown,
  _ownedSubtree: unknown,
  _marker: string,
  opts: MergeOptions = {},
): Effect.Effect<string, ManagedFileError> =>
  fail("format", opts.operation ?? "apply", { remediation: KEYS_MODE_UNSUPPORTED });
