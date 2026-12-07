import { Schema } from "effect";

import { ConfigLintRuleId } from "./config-lint-rules.ts";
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
  severity: Schema.Literals(["error", "warning"]).annotate({
    description: "Whether the finding prevents configuration validity.",
  }),
  /** Object keys and array indexes. Empty for the document root. */
  path: ValidationIssuePath,
  /** Human-readable description of the violation. */
  message: Schema.String,
  /** Likely fix, such as the closest allowed key or a Compose disposition. */
  suggestion: Schema.optionalKey(Schema.String),
  /** 1-based source line for diagnostics that can be located. */
  line: Schema.optionalKey(Schema.Number),
  /** 1-based source column for diagnostics that can be located. */
  column: Schema.optionalKey(Schema.Number),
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
  /** The linted app name (the Landofile `name:`, "" when unset). */
  app: Schema.String,
  /** Absolute path of the Landofile that was linted. */
  file: Schema.String,
  /** Whether the Landofile has no error-severity finding. */
  valid: Schema.Boolean,
  /** Ordered findings, including warnings that do not invalidate configuration. */
  violations: Schema.Array(ConfigLintViolation),
  skipped: Schema.optionalKey(
    Schema.Array(ConfigLintSkipEntry).check(Schema.isMaxLength(CONFIG_LINT_UNAVAILABLE_SKIP_LIMIT + 1)),
  ).annotate({ description: "Bounded coverage omissions, separate from findings and validity." }),
}).annotate({
  description:
    "Result of linting an application Landofile. Reports validity, ordered violations and any checks that could not be completed separately from the findings.",
});
export type ConfigLintResult = typeof ConfigLintResult.Type;
export type ConfigLintSkip = NonNullable<ConfigLintResult["skipped"]>[number];
