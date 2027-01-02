import { Effect, Schema } from "effect";

import { DuplicateMappingKey } from "../schema/duplicate-mapping-key.ts";
import { LandofileLayer } from "../schema/landofile-reference.ts";
import { ValidationIssue, ValidationIssuePath } from "../schema/validation-issue.ts";

export class RouteInputError extends Schema.TaggedError<RouteInputError>()("RouteInputError", {
  message: Schema.String.annotate({ description: "Human-readable route input failure." }),
  path: ValidationIssuePath.annotate({
    description: "Authored path of the conflicting route declaration, including its array index.",
  }),
  file: Schema.optional(Schema.String).annotate({ description: "File containing the authored route." }),
  otherPath: ValidationIssuePath.annotate({
    description: "Authored path of the earlier route declaration that conflicts.",
  }),
  otherFile: Schema.optional(Schema.String).annotate({
    description: "File containing the earlier conflicting route declaration.",
  }),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).annotate({
    description: "Action required to correct the route input.",
  }),
}) {}

export class LandofileNotFoundError extends Schema.TaggedError<LandofileNotFoundError>()(
  "LandofileNotFoundError",
  {
    message: Schema.String,
    cwd: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).pipe(
      Schema.withConstructorDefault(Effect.succeed("Run `lando init --name=<name>` to scaffold an app.")),
    ),
  },
) {}

export class LandofileParseError extends Schema.TaggedError<LandofileParseError>()("LandofileParseError", {
  message: Schema.String,
  filePath: Schema.String,
  sourcePath: Schema.optional(ValidationIssuePath).annotate({
    description: "Authored destination of a failed load expression.",
  }),
  sourceFile: Schema.optional(Schema.String).annotate({
    description: "Document declaring a failed eager expression, when different from its referenced file.",
  }),
  layer: Schema.optional(LandofileLayer).annotate({
    description: "Declaring Landofile layer of a failed source parse or load expression.",
  }),
  line: Schema.UndefinedOr(Schema.Number),
  column: Schema.UndefinedOr(Schema.Number),
  duplicateKey: Schema.optionalKey(DuplicateMappingKey).annotate({
    description: "Both keys' positions when a YAML mapping repeats a key.",
  }),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  cause: Schema.optional(Schema.Unknown),
}) {}

/** Native loading stays v4-only; conversion is an explicit user operation. */
export class Lando3LandofileDetected extends Schema.TaggedError<Lando3LandofileDetected>()(
  "Lando3LandofileDetected",
  {
    appRoot: Schema.String,
    sourceFile: Schema.String,
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/** A rejected secondary dialect must never reach the native layer merge. */
export class LandofileDialectMixError extends Schema.TaggedError<LandofileDialectMixError>()(
  "LandofileDialectMixError",
  {
    appRoot: Schema.String,
    canonicalFile: Schema.String,
    conflictingLayer: Schema.String,
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class LandofileFormConflictError extends Schema.TaggedError<LandofileFormConflictError>()(
  "LandofileFormConflictError",
  {
    message: Schema.String,
    layer: Schema.Literals(["base", "dist", "upstream", "canonical", "local", "user"]),
    yamlPath: Schema.String,
    typescriptPath: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class LandofileExpressionParseError extends Schema.TaggedError<LandofileExpressionParseError>()(
  "LandofileExpressionParseError",
  {
    message: Schema.String,
    filePath: Schema.String,
    line: Schema.optional(Schema.Number),
    column: Schema.optional(Schema.Number),
    expression: Schema.optional(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

export class LandofileExpressionForbiddenError extends Schema.TaggedError<LandofileExpressionForbiddenError>()(
  "LandofileExpressionForbiddenError",
  {
    message: Schema.String,
    helper: Schema.String,
    filePath: Schema.optional(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

export class LandofileExpressionEvalError extends Schema.TaggedError<LandofileExpressionEvalError>()(
  "LandofileExpressionEvalError",
  {
    message: Schema.String,
    filePath: Schema.optional(Schema.String),
    expression: Schema.optional(Schema.String),
    missingValue: Schema.optional(Schema.NullOr(Schema.String)).annotate({
      description: "The missing expression reference as authored, or null when it cannot be named.",
    }),
    missingInput: Schema.optional(Schema.String).annotate({
      description: "The omitted invocation input, or its scope for a computed key.",
    }),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

export class LandofileLoadOutsideRootError extends Schema.TaggedError<LandofileLoadOutsideRootError>()(
  "LandofileLoadOutsideRootError",
  {
    path: Schema.optional(ValidationIssuePath).annotate({ description: "Authored expression destination." }),
    layer: Schema.optional(LandofileLayer).annotate({ description: "Layer declaring the expression." }),
    message: Schema.String.annotate({ description: "Human-readable outside-root failure message." }),
    sourcePath: Schema.String.annotate({
      description: "Landofile or fragment containing the expression.",
    }),
    authoredPath: Schema.String.annotate({ description: "File path as authored in the expression." }),
    resolvedPath: Schema.optional(Schema.String).annotate({ description: "Resolved absolute file path." }),
    appRoot: Schema.String.annotate({ description: "App root that bounds local Landofile reads." }),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).annotate({
      description: "Action required to permit or contain the read.",
    }),
  },
) {}

export class LandofileLoadLimitError extends Schema.TaggedError<LandofileLoadLimitError>()(
  "LandofileLoadLimitError",
  {
    path: Schema.optional(ValidationIssuePath).annotate({ description: "Authored expression destination." }),
    layer: Schema.optional(LandofileLayer).annotate({ description: "Layer declaring the expression." }),
    message: Schema.String.annotate({
      description: "Human-readable Landofile load-limit failure message.",
    }),
    kind: Schema.Literals(["file-bytes", "files-per-expression", "recursion-depth"]).annotate({
      description: "Load limit that was exceeded.",
    }),
    limit: Schema.Number.annotate({ description: "Maximum value." }),
    observed: Schema.Number.annotate({ description: "Observed value that exceeded the maximum." }),
    sourcePath: Schema.String.annotate({
      description: "Landofile or fragment containing the expression.",
    }),
    authoredPath: Schema.optional(Schema.String).annotate({
      description: "File path as authored, when applicable.",
    }),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).annotate({
      description: "Expression or file change required.",
    }),
  },
) {}

export class LandofileImportRefMisuseError extends Schema.TaggedError<LandofileImportRefMisuseError>()(
  "LandofileImportRefMisuseError",
  {
    message: Schema.String.annotate({
      description: "Human-readable ImportRef placement failure message.",
    }),
    sourcePath: Schema.String.annotate({
      description: "Landofile or fragment containing the expression.",
    }),
    configPath: Schema.String.annotate({ description: "Configuration path that rejected the ImportRef." }),
    acceptingPath: Schema.String.annotate({
      description: "Nearest configuration path that accepts ImportRef values.",
    }),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).annotate({
      description: "Action required to use load or move the import.",
    }),
  },
) {}

export type LandofileLoadExpressionError =
  | LandofileImportRefMisuseError
  | LandofileLoadLimitError
  | LandofileLoadOutsideRootError;

export class LandofileValidationError extends Schema.TaggedError<LandofileValidationError>()(
  "LandofileValidationError",
  {
    message: Schema.String,
    file: Schema.String,
    cause: Schema.optional(Schema.Unknown),
    issues: Schema.Array(ValidationIssue),
    context: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)).annotate({
      description:
        "Machine-readable identifiers from an underlying configuration failure, excluding arbitrary values and native causes.",
    }),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).annotate({
      description: "Action required to correct the authored configuration.",
    }),
  },
) {}

export class ComposeKeyRejectedError extends Schema.TaggedError<ComposeKeyRejectedError>()(
  "ComposeKeyRejectedError",
  {
    message: Schema.String,
    source: Schema.String,
    service: Schema.optional(Schema.String),
    keyPath: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

const versionConstraintProvenance = (
  layer: "base" | "dist" | "upstream" | "canonical" | "local" | "user",
  order: 0 | 1 | 2 | 3 | 4 | 5,
) =>
  Schema.Struct({
    range: Schema.String,
    source: Schema.String,
    layer: Schema.Literal(layer),
    order: Schema.Literal(order),
  });

const VersionConstraintProvenance = Schema.Union([
  versionConstraintProvenance("base", 0),
  versionConstraintProvenance("dist", 1),
  versionConstraintProvenance("upstream", 2),
  versionConstraintProvenance("canonical", 3),
  versionConstraintProvenance("local", 4),
  versionConstraintProvenance("user", 5),
]);

/**
 * The running Lando core version does not satisfy the top-level
 * `lando: <semver-range>` constraint. `constraints` carries every unsatisfied
 * range paired with the source layer that declared it, alongside the running
 * version and remediation.
 */
export class LandofileVersionConstraintError extends Schema.TaggedError<LandofileVersionConstraintError>()(
  "LandofileVersionConstraintError",
  {
    message: Schema.String,
    constraints: Schema.Array(VersionConstraintProvenance),
    runningVersion: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/**
 * A config write (`app config set/unset/edit`, `meta config set/unset/edit`,
 * `meta global config set/unset/edit`) was rejected because the resulting
 * document failed schema validation or the target path was malformed. The
 * write is aborted with no partial change; `path` names the offending key
 * path (when known) and `remediation` explains how to fix it.
 */
export class LandofileWriteValidationError extends Schema.TaggedError<LandofileWriteValidationError>()(
  "LandofileWriteValidationError",
  {
    message: Schema.String,
    file: Schema.String,
    path: Schema.optional(Schema.String),
    issues: Schema.Array(ValidationIssue),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/**
 * A config write (`app config`, `meta config`, or `meta global config` `set`/`unset`/`edit`)
 * found its file changed after it was read and published nothing. Another writer's change
 * stays in place; `remediation` says how to apply this change to the current file. An `edit`
 * whose changes overlap the other writer's keeps the edited buffer at `recoveryFile`; when the
 * merged text failed validation instead, `issues` names what was wrong with it.
 */
export class ConfigWriteConflictError extends Schema.TaggedError<ConfigWriteConflictError>()(
  "ConfigWriteConflictError",
  {
    message: Schema.String,
    file: Schema.String,
    recoveryFile: Schema.optional(Schema.String),
    issues: Schema.optional(Schema.Array(ValidationIssue)),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

const HostApprovalPlace = {
  file: Schema.String.annotate({ description: "The file that declares the item." }),
  path: ValidationIssuePath.annotate({ description: "Where in the file. Empty when it is the whole file." }),
};

const ApprovedPath = Schema.Struct({
  path: Schema.String.annotate({ description: "The path the project gives." }),
  leadsTo: Schema.Union([
    Schema.Struct({ kind: Schema.Literals(["path", "dangling"]), target: Schema.String }),
    Schema.Struct({ kind: Schema.Literals(["unreadable", "decided-at-run"]) }),
  ]).annotate({
    description:
      "`path` is the file or folder `target`, after every link; `dangling` is a link to `target`, which does not exist; Lando cannot follow an `unreadable` path; and `decided-at-run` is an expression that has a value only when the step runs.",
  }),
});

/** One way a project asks to use the user's computer. */
export const HostApprovalRequest = Schema.Struct({
  kind: Schema.Literals([
    "event-command",
    "tooling-command",
    "tooling-var",
    "script",
    "typescript",
    "plugin",
    "git-credentials",
    "bind-mount",
    "secret-file",
    "env-file",
    "environment",
    "secret-reference",
    "build-context",
    "container-security",
    "readiness-command",
    "agent-forwarding",
  ]),
  ...HostApprovalPlace,
  detail: Schema.NonEmptyArray(Schema.String).annotate({
    description:
      "What the item does on this computer, in full, one entry for each line. Lines indented by four spaces or more are the project's own text; the others are Lando's. A line says so when part of the text is hidden.",
  }),
  outside: Schema.optionalKey(Schema.NonEmptyArray(ApprovedPath)).annotate({
    description: "The paths outside the project that the item reaches, or may reach.",
  }),
  changed: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "Set when you approved something else for the same setting, task, or file before. Left out where Lando can't tell, as for one step or env file of a list.",
  }),
});
export type HostApprovalRequest = typeof HostApprovalRequest.Type;

/** A check that failed before Lando could tell what the project asks for, so there is nothing to describe. */
const HostApprovalFailure = Schema.Struct({
  kind: Schema.Literals([
    "approval-store",
    "project-root",
    "plan-exposure",
    "scratch-infrastructure",
    "template-host-exposure",
  ]),
  ...HostApprovalPlace,
  detail: Schema.optionalKey(Schema.Never),
  outside: Schema.optionalKey(Schema.Never),
  changed: Schema.optionalKey(Schema.Never),
});

export const HostApprovalItem = Schema.Union([HostApprovalRequest, HostApprovalFailure]);
export type HostApprovalItem = typeof HostApprovalItem.Type;

/** The project has covered host authority that the user has not approved. */
export class HostApprovalRequiredError extends Schema.TaggedError<HostApprovalRequiredError>()(
  "HostApprovalRequiredError",
  {
    appRoot: Schema.String.annotate({ description: "Canonical root of the project requesting host access." }),
    items: Schema.NonEmptyArray(HostApprovalItem).annotate({
      description: "What the project asks to do on this computer, and where it says so.",
    }),
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/**
 * Programmatic `.lando.ts` Landofile violated the loader's sandbox policy
 * (forbidden module import, host shell-out, network fetch, or filesystem
 * access outside the app root).
 */
export class LandofileSandboxError extends Schema.TaggedError<LandofileSandboxError>()(
  "LandofileSandboxError",
  {
    message: Schema.String,
    filePath: Schema.String,
    violation: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

/**
 * Programmatic `.lando.ts` Landofile did not produce a value within the
 * configured execution timeout.
 */
export class LandofileTimeoutError extends Schema.TaggedError<LandofileTimeoutError>()(
  "LandofileTimeoutError",
  {
    message: Schema.String,
    filePath: Schema.String,
    timeoutMs: Schema.Number,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class LandofileLockMismatchError extends Schema.TaggedError<LandofileLockMismatchError>()(
  "LandofileLockMismatchError",
  {
    message: Schema.String,
    lockfile: Schema.String,
    source: Schema.String,
    expected: Schema.String,
    actual: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class LandofileIncludeError extends Schema.TaggedError<LandofileIncludeError>()(
  "LandofileIncludeError",
  {
    message: Schema.String,
    source: Schema.String,
    kind: Schema.Literals([
      "source-unresolved",
      "fetch-failed",
      "parse-failed",
      "forbidden-field",
      "outside-root",
      "cycle",
      "max-depth",
      "subpath-invalid",
      "auth",
      "missing-executable",
      "offline-miss",
    ]).annotate({
      description:
        "Failure class. offline-miss means the include cache does not hold the source and this load may not fetch it.",
    }),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    path: Schema.optional(ValidationIssuePath).annotate({
      description: "The failing include entry, as a path into the document that declares it.",
    }),
    file: Schema.optional(Schema.String).annotate({
      description: "The document that declares the failing include entry.",
    }),
    layer: Schema.optional(LandofileLayer).annotate({
      description: "The Landofile layer whose include resolution reached the failing entry.",
    }),
    retryAfterMs: Schema.optional(Schema.Number).annotate({
      description:
        "Server-requested Retry-After wait in milliseconds from a 429/503 response; absent when no valid hint was sent.",
    }),
  },
) {}
