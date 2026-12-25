import { Schema, SchemaTransformation } from "effect";
import { numberText } from "../yaml/index.ts";

import { APP_ENVIRONMENT_KEY } from "./global-config-map-limits.ts";
import { indexedPropertyNameCheck, propertyNameCheckedRecord } from "./property-name-check.ts";

// ==== Service dotenv =========================================================
// Values a service keeps in a fenced block of an app-relative dotenv file rather
// than in its process environment. The planner resolves every expression, refuses
// anything but literal text, merges the declarations of each file, and stamps the
// merged content onto ServicePlan.dotenv; the activation writer reconciles the
// block before any container is created. The schema stays plain so the published
// artifact keeps a stable root; the `.env` default is the planner's.

const DOTENV_FILE_DESCRIPTION =
  "Dotenv file this service keeps its settings in, relative to the app root. Defaults to .env.";

const DOTENV_SEED_DESCRIPTION =
  "App-root-relative file whose bytes start a missing dotenv file, usually .env.example. Lando then appends its own block below the copied text.";

const DOTENV_VALUES_DESCRIPTION =
  "Literal values Lando writes into the dotenv file as KEY=value lines. Names follow environment-variable syntax; values are text, numbers, or booleans.";

/**
 * Why an authored dotenv path is unusable, or `undefined` when it is a plain
 * app-relative file path. Absolute paths, Windows drive prefixes, backslashes,
 * `..` segments, a trailing slash, and the app root itself are rejected.
 */
export const dotenvFilePathIssue = (label: "file" | "seed", value: string): string | undefined => {
  if (value.length === 0) return `dotenv.${label} must be a non-empty path relative to the app root.`;
  if (value.includes("\0")) return `dotenv.${label} cannot contain NUL.`;
  if (value.includes("\\")) return `dotenv.${label} must use POSIX separators, not backslashes.`;
  if (value.startsWith("/")) {
    return `dotenv.${label} must be relative to the app root; absolute paths are rejected.`;
  }
  if (/^[A-Za-z]:/u.test(canonicalDotenvFilePath(value))) {
    return `dotenv.${label} cannot have a Windows drive prefix.`;
  }
  if (value.split("/").some((segment) => segment === "..")) {
    return `dotenv.${label} cannot contain a .. segment.`;
  }
  if (value.endsWith("/")) return `dotenv.${label} must name a file, not end with a slash.`;
  if (canonicalDotenvFilePath(value).length === 0) {
    return `dotenv.${label} must name a file inside the app root.`;
  }
  return undefined;
};

/** Canonical POSIX spelling for a validated app-relative dotenv path. */
export const canonicalDotenvFilePath = (value: string): string =>
  value
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");

const dotenvPath = (label: "file" | "seed") =>
  Schema.String.check(Schema.makeFilter((value) => dotenvFilePathIssue(label, value)));

const DOTENV_VALUE_MESSAGE = "A dotenv value must be literal text, a number, or a boolean.";

const DotenvValue = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]).annotate({
  message: DOTENV_VALUE_MESSAGE,
});

const DotenvValuesInput = propertyNameCheckedRecord(
  Schema.Record(Schema.String, DotenvValue).annotate({
    description: DOTENV_VALUES_DESCRIPTION,
    expected: "a map of environment-variable names to literal values",
  }),
  indexedPropertyNameCheck(
    APP_ENVIRONMENT_KEY,
    "Dotenv names must be POSIX environment-variable names ([A-Za-z_][A-Za-z0-9_]*).",
    "dotenv.invalid-name",
  ),
  indexedPropertyNameCheck(
    /^(?!__proto__(?![\s\S]))/u,
    'The key "__proto__" is reserved and cannot be used in a dotenv map. Choose another name.',
    "dotenv.reserved-name",
  ),
);

/**
 * Dotenv values as decoded runtime text: numbers and booleans stringify exactly
 * as they would be written, so the codec round-trip law holds over the field.
 */
export const ServiceDotenvValues = DotenvValuesInput.annotate({ description: DOTENV_VALUES_DESCRIPTION })
  .pipe(
    Schema.decodeTo(
      Schema.Record(Schema.String, Schema.String),
      SchemaTransformation.transform({
        decode: (input) =>
          Object.fromEntries(
            Object.entries(input).map(
              ([key, value]) => [key, typeof value === "number" ? numberText(value) : String(value)] as const,
            ),
          ),
        encode: (values) => values,
      }),
    ),
  )
  .annotate({ description: DOTENV_VALUES_DESCRIPTION });

/**
 * Service-authored dotenv intent: `services.<name>.dotenv`.
 */
export const ServiceDotenvConfig = Schema.Struct({
  file: Schema.optionalKey(dotenvPath("file")).annotateKey({ description: DOTENV_FILE_DESCRIPTION }),
  seed: Schema.optionalKey(dotenvPath("seed")).annotateKey({ description: DOTENV_SEED_DESCRIPTION }),
  values: ServiceDotenvValues.annotateKey({ description: DOTENV_VALUES_DESCRIPTION }),
}).annotate({
  identifier: "ServiceDotenvConfig",
  title: "Service Dotenv",
  description:
    "Settings Lando keeps in a fenced block of an app-relative dotenv file for this service, instead of its process environment.",
});
export type ServiceDotenvConfig = typeof ServiceDotenvConfig.Type;
