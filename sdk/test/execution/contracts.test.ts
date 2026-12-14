import { describe, expect, test } from "bun:test";
import { ExecutionError } from "@lando/sdk/errors";
import { ExecutionEvent, LandoEvent } from "@lando/sdk/events";
import {
  ExecutionAcquireInput,
  ExecutionArtifactRef,
  ExecutionObservation,
  ExecutionOperationMetadata,
  ExecutionPolicy,
  ExecutionProcessRequest,
  ExecutionProcessResult,
  ExecutionSessionOptions,
  ExecutionSessionService,
} from "@lando/sdk/execution";
import { ExecutionSessionService as RegisteredExecutionService } from "@lando/sdk/services";
import { Result, Schema, Stream } from "effect";

const policy = { operations: ["service", "artifact-read"], sourceRoots: ["/workspace"] } as const;
const metadata = { name: "Build project", source: "project-test" };
const instant = "2026-12-13T22:30:00.000Z";
const correlation = { sessionId: "session-1", operationId: "operation-1", environmentId: "env-1" };
const artifact = {
  artifactId: "artifact-1",
  digest: `sha256:${"a".repeat(64)}`,
  sizeBytes: 42,
  retained: false,
  producer: correlation,
};
const output = { text: "ok", capturedBytes: 2, droppedBytes: 0 };
const observation = {
  ...correlation,
  metadata,
  startedAt: instant,
  finishedAt: instant,
  outcome: "exited",
  exitCode: 2,
  artifacts: [artifact],
};
const host = { kind: "host-argv", binary: "bun", argv: ["--version"], env: {}, cwd: "." };
const service = {
  kind: "service",
  environmentId: "env-1",
  service: "app",
  argv: ["bun", "--version"],
  env: {},
  cwd: "/app",
};

const strict = { onExcessProperty: "error" } as const;
const roundTrip = <A, I>(schema: Schema.Codec<A, I>, input: unknown): A => {
  const decoded = Schema.decodeUnknownSync(schema)(input, strict);
  const encoded = Schema.encodeSync(schema)(decoded, strict);
  expect(Schema.decodeUnknownSync(schema)(JSON.parse(JSON.stringify(encoded)), strict)).toEqual(decoded);
  return decoded;
};
const reject = <A, I>(schema: Schema.Codec<A, I>, input: unknown) => {
  expect(Result.isFailure(Schema.decodeUnknownResult(schema)(input, strict))).toBe(true);
};

describe("programmable execution SDK contracts", () => {
  test("round-trips the seven schemas and applies finite policy defaults", () => {
    const decoded = roundTrip(ExecutionSessionOptions, { workspaceRoot: "/workspace", policy });
    expect(decoded.policy).toMatchObject({
      sourceRoots: ["/workspace"],
      mutableEnvironments: [],
      mountRoots: [],
      secretReferences: [],
      artifactGrants: [],
      captureBytes: 65_536,
      observationRecords: 256,
      artifactBytes: 67_108_864,
      sessionArtifactBytes: 268_435_456,
      allowAbsoluteMounts: false,
      allowSharedGlobalStorage: false,
    });
    roundTrip(ExecutionPolicy, {
      ...policy,
      mountRoots: ["/mounts"],
      mutableEnvironments: [{ kind: "owned" }, { kind: "borrowed", appId: "project-id" }],
      artifactGrants: [{ artifactId: "retained-1", operations: ["read"] }],
    });
    roundTrip(ExecutionOperationMetadata, metadata);
    roundTrip(ExecutionObservation, observation);
    roundTrip(ExecutionProcessRequest, host);
    roundTrip(ExecutionProcessRequest, { kind: "host-shell", source: "printf '%s' ok", env: {} });
    roundTrip(ExecutionProcessRequest, service);
    roundTrip(ExecutionProcessResult, { exitCode: 2, stdout: output, stderr: output });
    roundTrip(ExecutionArtifactRef, artifact);
  });

  test("rejects unbounded quotas, wildcard grants, and implicit or nonabsolute roots", () => {
    for (const workspaceRoot of ["relative", "C:relative", "\\relative", "/null\0path"]) {
      reject(ExecutionSessionOptions, { workspaceRoot, policy });
    }
    for (const workspaceRoot of ["C:\\workspace", "\\\\server\\share"]) {
      roundTrip(ExecutionSessionOptions, {
        workspaceRoot,
        policy: { ...policy, sourceRoots: [workspaceRoot] },
      });
    }
    reject(ExecutionSessionOptions, { workspaceRoot: "/workspace" });
    reject(ExecutionPolicy, { operations: [] });
    reject(ExecutionPolicy, { ...policy, mountRoots: ["relative"] });
    for (const captureBytes of [Number.POSITIVE_INFINITY, Number.NaN, -1, 32.5, 1_048_577]) {
      reject(ExecutionPolicy, { ...policy, captureBytes });
    }
    for (const observationRecords of [4097, -1, Number.POSITIVE_INFINITY]) {
      reject(ExecutionSessionOptions, { workspaceRoot: "/workspace", policy, observationRecords });
    }
    reject(ExecutionPolicy, { ...policy, artifactBytes: 1_073_741_825 });
    reject(ExecutionPolicy, { ...policy, sessionArtifactBytes: Number.POSITIVE_INFINITY });
    reject(ExecutionPolicy, { ...policy, deadlineMs: 0 });
    reject(ExecutionPolicy, { ...policy, operations: ["service", "unrecognized"] });
    reject(ExecutionPolicy, { ...policy, artifactGrants: [{ artifactId: "*", operations: ["read"] }] });
    reject(ExecutionPolicy, {
      ...policy,
      artifactGrants: [{ artifactId: "retained-1", operations: ["write"] }],
    });
    reject(ExecutionPolicy, { ...policy, artifactGrants: [{ artifactId: "retained-1", operations: [] }] });
  });

  test("mutation grants can select owned targets or exact borrowed App ids, never asserted provenance", () => {
    for (const grant of [
      { kind: "borrowed" },
      { kind: "borrowed", appId: "project-*" },
      { kind: "borrowed", appId: "project-id", runtimeId: "pretended-provenance" },
      { kind: "borrowed", environmentId: "transient-env-id" },
      { kind: "owned", appId: "project-id" },
      { kind: "all" },
    ])
      reject(ExecutionPolicy, { ...policy, mutableEnvironments: [grant] });
  });

  test("keeps root roles, live handles and request variants distinct", () => {
    reject(ExecutionProcessRequest, { ...host, cwd: "/workspace" });
    reject(ExecutionProcessRequest, { ...host, cwd: "C:\\workspace" });
    reject(ExecutionProcessRequest, { ...service, cwd: "relative" });
    reject(ExecutionProcessRequest, { ...service, argv: [] });
    reject(ExecutionProcessRequest, { ...service, env: { "INVALID=KEY": "a" } });
    reject(ExecutionProcessRequest, {
      ...service,
      env: { KEY: { _tag: "SecretRef", reference: "key", value: "extra" } },
    });
    reject(ExecutionProcessRequest, { ...service, environment: { id: "forged-id" } });
    reject(ExecutionProcessRequest, { ...host, environment: { id: "forged-id" } });
    reject(ExecutionProcessRequest, { ...host, stdin: Stream.empty });
    reject(ExecutionProcessRequest, { ...host, source: "printf ok" });
    reject(ExecutionProcessRequest, { ...host, terminal: { columns: 0, rows: 24 } });
    reject(ExecutionProcessRequest, { kind: "host-shell", source: "", env: {} });
    // The wire form represents a request for a capability, not evidence that the host supports it.
    roundTrip(ExecutionProcessRequest, { ...host, terminal: { columns: 80, rows: 24 } });
  });

  test("requires foreground acquisition before admission and leaves authored config in wire form", () => {
    roundTrip(ExecutionAcquireInput, { source: { kind: "fork", path: "." }, detached: false });
    roundTrip(ExecutionAcquireInput, { source: { kind: "recipe", ref: "drupal" }, detached: false });
    const config = { name: "sandbox", services: { app: { type: "php" } } };
    roundTrip(ExecutionAcquireInput, {
      source: { kind: "config", config, sourceRoot: "/outside-the-workspace" },
      detached: false,
    });
    for (const detached of [undefined, true, "false", 0, null]) {
      reject(ExecutionAcquireInput, { source: { kind: "fork" }, detached });
    }
    reject(ExecutionAcquireInput, { source: { kind: "from-recipe", ref: "drupal" }, detached: false });
    reject(ExecutionAcquireInput, {
      source: { kind: "config", config, sourceRoot: "relative" },
      detached: false,
    });
    reject(ExecutionAcquireInput, { source: { kind: "config", config }, detached: false });
    reject(ExecutionAcquireInput, { source: { kind: "fork", config }, detached: false });
  });

  test("requires an observed exit and excludes raw payload from observations", () => {
    const { exitCode, ...withoutExit } = observation;
    reject(ExecutionObservation, withoutExit);
    roundTrip(ExecutionObservation, { ...withoutExit, outcome: "cancelled" });
    reject(ExecutionObservation, { ...observation, value: { secret: "no" } });
    reject(ExecutionObservation, { ...observation, metadata: { ...metadata, env: {} } });
    reject(ExecutionObservation, { ...observation, argv: ["raw"] });
    reject(ExecutionObservation, { ...observation, artifacts: [{ ...artifact, bytes: [42] }] });
    reject(ExecutionOperationMetadata, { name: "invalid\n" });
    reject(ExecutionArtifactRef, { ...artifact, path: "/private-path" });
    reject(ExecutionArtifactRef, { ...artifact, sizeBytes: 1_073_741_825 });
    reject(ExecutionArtifactRef, { ...artifact, digest: `${artifact.digest}\n` });
    reject(ExecutionProcessResult, { stdout: output, stderr: output });
    reject(ExecutionProcessResult, {
      exitCode,
      stdout: { ...output, text: "é".repeat(524_289) },
      stderr: output,
    });
  });

  test("registers exactly five metadata-only events and five independently tagged errors", () => {
    const eventBase = { scope: "execution", sessionId: "session-1", timestamp: instant };
    const operation = { ...eventBase, operationId: "operation-1", metadata };
    const events = [
      { ...eventBase, _tag: "execution-session-opened", policy: { operations: ["service"] } },
      { ...operation, _tag: "execution-operation-started" },
      { ...operation, _tag: "execution-operation-finished", outcome: "failed" },
      { ...eventBase, _tag: "execution-session-closing" },
      { ...eventBase, _tag: "execution-session-closed", cleanup: "incomplete" },
    ];
    expect(ExecutionEvent.members).toHaveLength(events.length);
    for (const event of events) {
      roundTrip(ExecutionEvent, event);
      roundTrip(LandoEvent, event);
      reject(ExecutionEvent, { ...event, raw: "never emitted" });
    }
    reject(ExecutionEvent, { ...events[0], policy: { operations: ["service"], sourceRoots: ["/private"] } });
    const errors = [
      { _tag: "ExecutionPolicyError" },
      { _tag: "ExecutionSessionClosedError" },
      { _tag: "ExecutionCapabilityUnavailableError", capability: "host-pty" },
      { _tag: "ExecutionProcessStateError" },
      { _tag: "ExecutionArtifactError" },
    ];
    expect(ExecutionError.members).toHaveLength(errors.length);
    for (const error of errors) {
      roundTrip(ExecutionError, {
        ...error,
        message: "Not available",
        remediation: "Use a supported target",
      });
      reject(ExecutionError, { ...error, message: "Not available", remediation: " " });
    }
    expect(ExecutionSessionService).toBe(RegisteredExecutionService);
  });
});
