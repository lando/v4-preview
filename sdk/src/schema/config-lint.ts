import { Schema } from "effect";

import { ConfigLintRuleId, ConfigLintSeverity } from "./config-lint-rules.ts";
import { DuplicateMappingKey } from "./duplicate-mapping-key.ts";
import { LandofileLayer } from "./landofile-reference.ts";
import { ValidationIssue, ValidationIssuePath } from "./validation-issue.ts";

// Config-lint result shapes — the stable, editor/LSP-facing output of
// `lando app:config:lint`. Validating a Landofile against the canonical
// `LandofileShape` schema yields zero or more structured violations. The
// JSON form of `ConfigLintResult` is the contract IDE integrations consume,
// so both shapes participate in the schema-snapshot gate.

/**
 * A single config lint finding, addressed for inline editor
 * diagnostics.
 */
export const ConfigLintViolation = Schema.Struct({
  rule: ConfigLintRuleId.annotate({ description: "Registered diagnostic rule identifier." }),
  reason: Schema.optionalKey(Schema.String).annotate({
    description:
      "Machine-readable cause within a registered rule. landofile.load findings carry a nested diagnostic rule or the load failure's tag; reasons are not restricted to registered rule identifiers.",
  }),
  severity: ConfigLintSeverity.annotate({
    description: "Errors invalidate configuration; warnings and informational findings do not.",
  }),
  /** Object keys and array indexes. Empty for the document root. */
  path: ValidationIssuePath,
  displayPath: ValidationIssue.fields.displayPath,
  /** Human-readable description of the violation. */
  message: Schema.String,
  detail: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Lines under the message, such as what an approval allows. Their indentation has meaning.",
  }),
  /** Likely fix, such as the closest allowed key or a Compose disposition. */
  suggestion: Schema.optionalKey(Schema.String),
  line: ValidationIssue.fields.line,
  column: ValidationIssue.fields.column,
  duplicateKey: Schema.optionalKey(DuplicateMappingKey).annotate({
    description: "Both keys' positions when a YAML mapping repeats a key.",
  }),
  scopes: Schema.optionalKey(
    Schema.Array(Schema.Literals(["fragment", "effective"])).annotate({
      description: "Scopes containing this defect, ordered fragment then effective without duplicates.",
    }),
  ),
  source: ValidationIssue.fields.source,
  related: ValidationIssue.fields.related,
}).annotate({
  description:
    "One structured Landofile lint finding. Includes the diagnostic rule, severity, affected configuration path, message and optional source location or suggestion.",
});
export type ConfigLintViolation = typeof ConfigLintViolation.Type;

export const CONFIG_LINT_UNAVAILABLE_SKIP_LIMIT = 100;

const ConfigLintSkipEntry = Schema.Struct({
  stage: Schema.Literals(["effective", "resolve", "planning"]).annotate({
    description: "First lint stage affected by this omission.",
  }),
  reason: Schema.Literals([
    "load-failure",
    "unavailable",
    "earlier-errors",
    "diagnostic-document",
    "capabilities-undeclared",
  ]).annotate({ description: "Stable machine-readable reason the work was not checked." }),
  path: Schema.optionalKey(ValidationIssuePath).annotate({
    description: "Effective path of the omitted entry, when known.",
  }),
  source: Schema.optionalKey(
    Schema.Struct({ file: Schema.String, layer: LandofileLayer, path: ValidationIssuePath }),
  ).annotate({ description: "Authored location of the failure that caused the omission, when known." }),
  message: Schema.String.annotate({
    description: "Short explanation of what was not checked and why.",
  }),
}).annotate({ identifier: "ConfigLintSkip" });

/**
 * The full result of linting one Landofile against the canonical schema.
 * `valid` is true when no error-severity violation exists.
 */
export const ConfigLintResult = Schema.Struct({
  app: Schema.String.annotate({
    description: "Name of the linted app from the Landofile, or an empty string when unset.",
  }),
  /** Primary file for this report: the first non-script error's file when errors exist, or the first non-script warning's file when valid, otherwise the discovered Landofile. */
  file: Schema.String.annotate({
    description:
      "Absolute path of the primary file for this report: the first non-script error's file when errors exist, or the first non-script warning's file when valid, otherwise the discovered Landofile.",
  }),
  /** Absolute path of the app's discovered Landofile, separate from `file` so script paths and sourceless diagnostics stay app-rooted. */
  landofile: Schema.String.annotate({
    description:
      "Absolute path of the app's discovered Landofile, independent of which included or layered file holds the primary finding.",
  }),
  valid: Schema.Boolean.annotate({ description: "Whether the Landofile has no error-severity finding." }),
  violations: Schema.Array(ConfigLintViolation).annotate({
    description: "Ordered findings, including warnings that do not invalidate configuration.",
  }),
  skipped: Schema.optionalKey(
    Schema.Array(ConfigLintSkipEntry).check(Schema.isMaxLength(CONFIG_LINT_UNAVAILABLE_SKIP_LIMIT + 1)),
  ).annotate({ description: "Bounded coverage omissions, separate from findings and validity." }),
}).annotate({
  description:
    "Result of linting an application Landofile. Reports validity, ordered violations and any checks that could not be completed separately from the findings.",
});
export type ConfigLintResult = typeof ConfigLintResult.Type;
export type ConfigLintSkip = NonNullable<ConfigLintResult["skipped"]>[number];
