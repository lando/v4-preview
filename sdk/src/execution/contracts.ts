import { Schema } from "effect";
import { withDefaultKey } from "../schema/default-key.ts";
import { EnvironmentValue, SecretReference } from "../schema/environment-value.ts";
import { LandofileAuthoringShapeWire } from "../schema/landofile-authoring.ts";
import { IsolateMode } from "../schema/networking.ts";
import { AbsoluteContainerPath, AbsolutePath, ServiceName } from "../schema/primitives.ts";
import { ScratchForkExcludes } from "../schema/scratch-fork-excludes.ts";

// Decode untrusted input with onExcessProperty: "error", as for other SDK wire contracts.
const boundedInt = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const bytes = boundedInt(0, Number.MAX_SAFE_INTEGER);
const path = Schema.NonEmptyString.check(Schema.isMaxLength(4096), Schema.isPattern(/^[^\0]+$/u));
const hostAbsolutePattern = /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)(?![\s\S]*\0)[\s\S]*$/u;
const absoluteHostPath = AbsolutePath.check(Schema.isMaxLength(4096), Schema.isPattern(hostAbsolutePattern));
const relativeHostPath = path.check(Schema.isPattern(/^(?![\\/]|[A-Za-z]:)/u));
const timestamp = Schema.DateTimeUtcFromString;
const safeText = Schema.NonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[^\p{Cc}\p{Zl}\p{Zp}]+(?![\s\S])/u),
);
/** Id syntax alone never confers authority. */
const executionId = Schema.NonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]*(?![\s\S])/u),
);

const CAPTURE_DEFAULT = 64 * 1024;
const CAPTURE_MAX = 1024 * 1024;
const RECORDS_DEFAULT = 256;
const RECORDS_MAX = 4096;
const ARTIFACT_DEFAULT = 64 * 1024 * 1024;
const SESSION_ARTIFACT_DEFAULT = 256 * 1024 * 1024;
const deadline = boundedInt(1, 24 * 60 * 60 * 1000);
const capture = boundedInt(0, CAPTURE_MAX);
const recordCount = boundedInt(0, RECORDS_MAX);
const artifactSize = boundedInt(0, 1024 * 1024 * 1024);
const sessionArtifactSize = boundedInt(0, 4 * 1024 * 1024 * 1024);

export const executionOperationKind = Schema.Literals([
  "host-argv",
  "host-shell",
  "service",
  "lifecycle",
  "tooling",
  "hooks",
  "artifact-collect",
  "artifact-retain",
  "artifact-read",
  "artifact-remove",
]);
const artifactOperations = Schema.Array(Schema.Literals(["read", "remove"])).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2),
  Schema.isUnique(),
);
const artifactGrant = Schema.Struct({
  artifactId: executionId.annotate({
    description: "Exact retained artifact id; wildcards are not supported.",
  }),
  operations: artifactOperations.annotate({ description: "Permitted actions for this artifact." }),
});
const mutableEnvironmentTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("owned").annotate({
      description: "A scratch environment acquired by this session.",
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("borrowed").annotate({
      description: "An App handle borrowed from this session's retained runtime.",
    }),
    appId: executionId.annotate({
      description: "Exact stable App id. The handle must also have verified retained-runtime provenance.",
    }),
  }),
]);
const roots = Schema.Array(absoluteHostPath).check(Schema.isMaxLength(128));
export const ExecutionPolicy = Schema.Struct({
  operations: Schema.Array(executionOperationKind)
    .check(Schema.isMaxLength(executionOperationKind.literals.length), Schema.isUnique())
    .annotate({ description: "Explicitly permitted operation kinds. An empty list permits none." }),
  mutableEnvironments: Schema.Array(mutableEnvironmentTarget)
    .check(Schema.isMaxLength(256))
    .pipe(
      withDefaultKey([], {
        description: "Environment targets authorized for mutation. An empty list permits none.",
      }),
    ),
  sourceRoots: roots.annotate({
    description: "Absolute host directories allowed for read, copy and host cwd. These do not grant mounts.",
  }),
  mountRoots: roots.pipe(
    withDefaultKey([], { description: "Independent host directories allowed as bind mount sources." }),
  ),
  allowAbsoluteMounts: Schema.Boolean.pipe(
    withDefaultKey(false, {
      description: "Whether absolute host bind mounts can be admitted under mountRoots.",
    }),
  ),
  allowSharedGlobalStorage: Schema.Boolean.pipe(
    withDefaultKey(false, { description: "Whether shared global storage can be admitted." }),
  ),
  artifactGrants: Schema.Array(artifactGrant)
    .check(Schema.isMaxLength(256))
    .pipe(
      withDefaultKey([], {
        description: "Exact-id read or remove grants for retained artifacts from another session.",
      }),
    ),
  secretReferences: Schema.Array(SecretReference.check(Schema.isMaxLength(256)))
    .check(Schema.isMaxLength(256), Schema.isUnique())
    .pipe(
      withDefaultKey([], {
        description: "References eligible for resolution. Do not include secret values.",
      }),
    ),
  captureBytes: capture.pipe(
    withDefaultKey(CAPTURE_DEFAULT, { description: "Maximum captured bytes per output stream." }),
  ),
  observationRecords: recordCount.pipe(
    withDefaultKey(RECORDS_DEFAULT, { description: "Maximum operation records kept in the session." }),
  ),
  artifactBytes: artifactSize.pipe(
    withDefaultKey(ARTIFACT_DEFAULT, { description: "Maximum bytes in one artifact." }),
  ),
  sessionArtifactBytes: sessionArtifactSize.pipe(
    withDefaultKey(SESSION_ARTIFACT_DEFAULT, { description: "Maximum artifact bytes held by the session." }),
  ),
  deadlineMs: Schema.optionalKey(deadline).annotate({
    description: "Maximum operation deadline in milliseconds, if configured.",
  }),
}).annotate({
  description: "Admission grants and ceilings for a trusted execution session, not a sandbox.",
});
export type ExecutionPolicy = typeof ExecutionPolicy.Type;

export const executionLabel = safeText.annotate({
  description: "Single-line nonsecret session label.",
});
export const ExecutionSessionOptions = Schema.Struct({
  workspaceRoot: absoluteHostPath.annotate({
    description: "Existing absolute workspace directory. Its canonical path must be inside a source root.",
  }),
  policy: ExecutionPolicy.annotate({ description: "Required admission grants and resource ceilings." }),
  label: Schema.optionalKey(executionLabel),
  captureBytes: Schema.optionalKey(capture).annotate({
    description: "Requested capture bytes per stream. Cannot exceed policy.",
  }),
  observationRecords: Schema.optionalKey(recordCount).annotate({
    description: "Requested retained record count. Cannot exceed policy.",
  }),
  artifactBytes: Schema.optionalKey(artifactSize).annotate({
    description: "Requested bytes per artifact. Cannot exceed policy.",
  }),
  sessionArtifactBytes: Schema.optionalKey(sessionArtifactSize).annotate({
    description: "Requested total artifact bytes. Cannot exceed policy.",
  }),
  deadlineMs: Schema.optionalKey(deadline).annotate({
    description: "Requested operation deadline in milliseconds. Cannot exceed policy.",
  }),
}).annotate({
  description: "Input for opening a caller-scoped execution session without acquiring an environment.",
});
export type ExecutionSessionOptions = typeof ExecutionSessionOptions.Encoded;

export const ExecutionOperationMetadata = Schema.Struct({
  name: safeText.annotate({ description: "Single-line nonsecret operation name." }),
  source: Schema.optionalKey(safeText).annotate({
    description: "Nonsecret source identity, not source contents.",
  }),
}).annotate({ description: "Safe metadata supplied with an invocation." });
export type ExecutionOperationMetadata = typeof ExecutionOperationMetadata.Type;

export const executionSessionId = executionId.annotate({ description: "Owning execution session id." });
export const executionOperationId = executionId.annotate({
  description: "Execution operation id within the session.",
});
export const executionEnvironmentId = executionId.annotate({
  description: "Environment id within the session.",
});
const producer = Schema.Struct({
  sessionId: executionSessionId,
  operationId: executionOperationId,
  environmentId: Schema.optionalKey(executionEnvironmentId),
}).annotate({ description: "Execution producer identities." });

export const ExecutionArtifactRef = Schema.Struct({
  artifactId: executionId.annotate({
    description: "Exact artifact identity; possession does not grant access.",
  }),
  digest: Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}(?![\s\S])/u)).annotate({
    description: "SHA-256 digest of the complete file.",
  }),
  sizeBytes: artifactSize.annotate({ description: "Size of the complete file in bytes." }),
  mediaType: Schema.optionalKey(safeText).annotate({ description: "Optional declared media type." }),
  producer,
  retained: Schema.Boolean.annotate({
    description: "Whether ownership has moved to persistent local storage.",
  }),
}).annotate({
  description: "Metadata identifying a completed local artifact, without its location or contents.",
});
export type ExecutionArtifactRef = typeof ExecutionArtifactRef.Type;

const exitCode = boundedInt(-2_147_483_648, 4_294_967_295).annotate({
  description: "Observed process exit code. Never a guessed replacement.",
});
export const executionOutcome = Schema.Literals([
  "succeeded",
  "exited",
  "failed",
  "timed-out",
  "cancelled",
]).annotate({ description: "Terminal outcome of the invocation or process." });
const captureCounts = {
  capturedBytes: capture.annotate({ description: "Bytes retained for this stream." }),
  droppedBytes: bytes.annotate({ description: "Bytes omitted from this stream." }),
};
const captureCountsSchema = Schema.Struct(captureCounts);
export const executionTruncation = Schema.Struct({
  stdout: captureCountsSchema.annotate({ description: "Standard-output capture and truncation counts." }),
  stderr: captureCountsSchema.annotate({ description: "Standard-error capture and truncation counts." }),
}).annotate({ description: "Output counts only, without captured contents." });

const observationFields = {
  sessionId: executionSessionId,
  operationId: executionOperationId,
  environmentId: Schema.optionalKey(executionEnvironmentId),
  metadata: ExecutionOperationMetadata.annotate({ description: "Nonsecret operation metadata." }),
  startedAt: timestamp.annotate({ description: "UTC instant when the operation began." }),
  finishedAt: timestamp.annotate({ description: "UTC instant when the operation ended." }),
  truncation: Schema.optionalKey(executionTruncation),
  artifacts: Schema.optionalKey(Schema.Array(ExecutionArtifactRef).check(Schema.isMaxLength(256))).annotate({
    description: "Metadata for published artifacts; never file contents.",
  }),
};
export const ExecutionObservation = Schema.Union([
  Schema.Struct({
    ...observationFields,
    outcome: Schema.Literal("exited").annotate({ description: "A real process exit was observed." }),
    exitCode,
  }),
  Schema.Struct({
    ...observationFields,
    outcome: Schema.Literals(["succeeded", "failed", "timed-out", "cancelled"]).annotate({
      description: "Invocation completion, failure, deadline, or cancellation.",
    }),
    exitCode: Schema.optionalKey(exitCode),
  }),
]).annotate({
  description: "Bounded terminal observation metadata. It never includes task values, input, or output.",
});
export type ExecutionObservation = typeof ExecutionObservation.Type;

const terminal = Schema.Struct({
  columns: boundedInt(1, 65535).annotate({ description: "Initial terminal width in columns." }),
  rows: boundedInt(1, 65535).annotate({ description: "Initial terminal height in rows." }),
}).annotate({
  description: "Explicit PTY request and initial dimensions. Host execution does not support PTY.",
});
const arg = Schema.String.check(Schema.isMaxLength(65_536), Schema.isPattern(/^[^\0]*$/u));
const argv = Schema.Array(arg).check(Schema.isMaxLength(1024));
const processFields = {
  env: Schema.Record(
    Schema.NonEmptyString.check(
      Schema.isMaxLength(256),
      Schema.isPattern(/^(?!__proto__(?![\s\S]))[^=\0]+(?![\s\S])/u),
    ),
    EnvironmentValue,
  )
    .check(Schema.isMaxProperties(256))
    .annotate({
      description: "Explicit environment descriptors; no ambient credential forwarding.",
    }),
  deadlineMs: Schema.optionalKey(deadline).annotate({
    description: "Deadline in milliseconds. Interactive work has no implicit deadline.",
  }),
  captureBytes: Schema.optionalKey(capture).annotate({
    description: "Maximum bytes to capture per output stream within session limits.",
  }),
  terminal: Schema.optionalKey(terminal),
};

export const ExecutionProcessRequest = Schema.Union([
  Schema.Struct({
    ...processFields,
    kind: Schema.Literal("host-argv").annotate({ description: "Run a host binary with explicit arguments." }),
    cwd: Schema.optionalKey(relativeHostPath).annotate({
      description: "Working directory relative to workspaceRoot; omission uses workspaceRoot.",
    }),
    binary: path.annotate({ description: "Executable name or path supplied to the host runner." }),
    argv: argv.annotate({ description: "Arguments supplied without shell interpretation." }),
  }),
  Schema.Struct({
    ...processFields,
    kind: Schema.Literal("host-shell").annotate({
      description: "Evaluate explicitly supplied host shell source.",
    }),
    cwd: Schema.optionalKey(relativeHostPath).annotate({
      description: "Working directory relative to workspaceRoot; omission uses workspaceRoot.",
    }),
    source: Schema.NonEmptyString.check(Schema.isMaxLength(65_536), Schema.isPattern(/^[^\0]+$/u)).annotate({
      description: "Explicit shell source; never included in observations.",
    }),
  }),
  Schema.Struct({
    ...processFields,
    kind: Schema.Literal("service").annotate({
      description: "Run an argv-shaped command in an app service.",
    }),
    cwd: Schema.optionalKey(AbsoluteContainerPath.check(Schema.isMaxLength(4096))).annotate({
      description: "Absolute working directory within the service container, if supplied.",
    }),
    environmentId: executionEnvironmentId,
    service: ServiceName.check(
      Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]*(?![\s\S])/u),
      Schema.isMaxLength(128),
    ).annotate({ description: "Target service in the retained environment." }),
    argv: argv
      .check(Schema.isMinLength(1))
      .annotate({ description: "Command and arguments supplied without shell interpretation." }),
  }),
]).annotate({
  description:
    "Serializable process request data. The live API separately requires an environment handle and accepts a stdin stream.",
});
export type ExecutionProcessRequest = typeof ExecutionProcessRequest.Type;

const encoder = new TextEncoder();
const capturedText = Schema.String.check(
  Schema.isMaxLength(CAPTURE_MAX),
  Schema.makeFilter((text) => encoder.encode(text).byteLength <= CAPTURE_MAX, {
    message: "Captured output exceeds the maximum byte length",
  }),
);
const capturedStream = Schema.Struct({
  ...captureCounts,
  text: capturedText.annotate({
    description: "Bounded, redacted text for the authorized caller, not an exact-byte transfer.",
  }),
});

export const ExecutionProcessResult = Schema.Struct({
  exitCode,
  stdout: capturedStream.annotate({ description: "Bounded standard-output capture." }),
  stderr: capturedStream.annotate({ description: "Bounded standard-error capture." }),
}).annotate({
  description: "Observed process exit and bounded capture, including on nonzero exit.",
});
export type ExecutionProcessResult = typeof ExecutionProcessResult.Type;

export const ExecutionAcquireInput = Schema.Struct({
  source: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("fork"), path: Schema.optionalKey(path) }),
    Schema.Struct({ kind: Schema.Literal("recipe"), ref: path }),
    Schema.Struct({
      kind: Schema.Literal("config"),
      config: LandofileAuthoringShapeWire,
      sourceRoot: absoluteHostPath,
    }),
  ]),
  detached: Schema.Literal(false),
  name: Schema.optionalKey(safeText),
  answers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  yes: Schema.optionalKey(Schema.Boolean),
  nonInteractive: Schema.optionalKey(Schema.Boolean),
  recipeTsConsent: Schema.optionalKey(Schema.Literals(["granted", "ask"])),
  isolate: Schema.optionalKey(IsolateMode),
  cwdMountTarget: Schema.optionalKey(AbsoluteContainerPath),
  shareGlobalStorage: Schema.optionalKey(Schema.Boolean),
  excludes: Schema.optionalKey(ScratchForkExcludes),
  keepOnFailure: Schema.optionalKey(Schema.Boolean),
  noLocalOverrides: Schema.optionalKey(Schema.Boolean),
  noHostnameSuffix: Schema.optionalKey(Schema.Boolean),
  hostnames: Schema.optionalKey(Schema.Array(Schema.String)),
}).annotate({ description: "Session-only scratch input. Always acquired in the foreground." });
export type ExecutionAcquireInput = typeof ExecutionAcquireInput.Encoded;
