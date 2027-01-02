// Literal preservation keeps decoding discriminants and declared keys, but it
// does not make every redacted document schema-valid: a free-text refinement can
// still reject the [redacted] value the policy produced.
import { describe, expect, test } from "bun:test";
import {
  buildCommandResultEnvelope,
  commandResultEnvelopePolicy,
  encodeCommandResult,
  encodeStreamEventFrame,
  encodeStreamResultFrame,
  redactValueWithPolicy,
  structuralRedaction,
} from "@lando/sdk/command-result";
import { LandoEvent, TaskDetailEvent } from "@lando/sdk/events";
import {
  CommandResultEnvelope,
  SchemaNotCredentialAnnotationId,
  SecretRef,
  StartAppResult,
  StreamFrame,
} from "@lando/sdk/schema";
import { REDACTED, createRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";

const envelope = (line: string) => Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(line));
const frame = (line: string) => Schema.decodeUnknownSync(StreamFrame)(JSON.parse(line));

const resultOptions = (value: unknown, resultSchema: Schema.Codec<unknown, unknown>, values: string[]) => ({
  command: "test:result",
  resultSchema,
  outcome: { _tag: "success" as const, value },
  redactor: createRedactor("secrets", { values }),
});

describe("schema-fixed string exemptions", () => {
  test("keeps envelope and result literals while free text stays redacted", () => {
    const resultSchema = Schema.Struct({
      kind: Schema.Literals(["tooling", "plugin"]),
      message: Schema.String,
    });
    const input = resultOptions({ kind: "tooling", message: "tooling broke" }, resultSchema, [
      "tooling",
      "v4",
    ]);
    const line = Effect.runSync(encodeCommandResult(input));
    const decoded = envelope(line);
    expect(decoded.apiVersion).toBe("v4");
    expect(decoded.result).toEqual({ kind: "tooling", message: `${REDACTED} broke` });
    expect(line).not.toContain("tooling broke");
    expect(decoded.ok).toBe(true);
    const yaml = Bun.YAML.parse(Effect.runSync(encodeCommandResult({ ...input, format: "yaml" })));
    expect(yaml).toEqual(JSON.parse(line));
  });

  test("keeps schema-declared keys and redacts dynamic keys", () => {
    const declared = Schema.Struct({ command: Schema.Literal("safe") });
    const declaredLine = Effect.runSync(
      encodeCommandResult(resultOptions({ command: "safe" }, declared, ["command"])),
    );
    expect(envelope(declaredLine).result).toEqual({ command: "safe" });

    const declaredText = Schema.Struct({ command: Schema.String });
    const textLine = Effect.runSync(
      encodeCommandResult(resultOptions({ command: "run" }, declaredText, ["command"])),
    );
    expect(envelope(textLine).result).toEqual({ command: "run" });

    const dynamic = Schema.Record(Schema.String, Schema.String);
    const dynamicLine = Effect.runSync(
      encodeCommandResult(resultOptions({ "dynamic-secret": "value" }, dynamic, ["dynamic-secret"])),
    );
    // The key is schema-indexed but also secret-named, so the rule masks the entry.
    expect(JSON.parse(dynamicLine).result).toEqual({ [REDACTED]: REDACTED });
  });
});

describe("ambiguous schema positions stay redacted", () => {
  test("a String union member keeps a literal redacted", () => {
    const ambiguous = Schema.Union([Schema.Literal("tooling"), Schema.String]);
    const line = Effect.runSync(encodeCommandResult(resultOptions("tooling", ambiguous, ["tooling"])));
    expect(JSON.parse(line).result).toBe(REDACTED);
  });

  test("an Unknown union member keeps a matched struct redacted", () => {
    const ambiguous = Schema.Union([Schema.Struct({ kind: Schema.Literal("tooling") }), Schema.Unknown]);
    const line = Effect.runSync(
      encodeCommandResult(resultOptions({ kind: "tooling" }, ambiguous, ["tooling", "kind"])),
    );
    expect(JSON.parse(line).result).toEqual({ [REDACTED]: REDACTED });
  });
});

describe("encoded transforms and classes", () => {
  test("keeps the encoded literal tag of a TaggedError class", () => {
    class SampleError extends Schema.TaggedError<SampleError>()("SampleError", {
      message: Schema.String,
    }) {}
    const line = Effect.runSync(
      encodeCommandResult(
        resultOptions(new SampleError({ message: "boom" }), SampleError, ["SampleError", "boom"]),
      ),
    );
    expect(envelope(line).result).toEqual({ _tag: "SampleError", message: REDACTED });
  });

  test("keeps literals inside recursive schemas", () => {
    interface Node {
      readonly kind: "node";
      readonly label: string;
      readonly children: ReadonlyArray<Node>;
    }
    const Node: Schema.Codec<Node> = Schema.Struct({
      kind: Schema.Literal("node"),
      label: Schema.String,
      children: Schema.Array(Schema.suspend((): Schema.Codec<Node> => Node)),
    });
    const value: Node = {
      kind: "node",
      label: "node-label",
      children: [{ kind: "node", label: "child-label", children: [] }],
    };
    const line = Effect.runSync(
      encodeCommandResult(resultOptions(value, Node, ["node", "node-label", "child-label"])),
    );
    expect(envelope(line).result).toEqual({
      kind: "node",
      label: REDACTED,
      children: [{ kind: "node", label: REDACTED, children: [] }],
    });
  });
});

describe("projection and frames", () => {
  test("projects out of the masked envelope, keeping what the full envelope shows", () => {
    // The union is told apart by `source`; projecting `document` away from it
    // must not lose the branch that proves `kind` is a literal.
    const resultSchema = Schema.Union([
      Schema.Struct({
        source: Schema.Literal("merged"),
        document: Schema.Struct({ kind: Schema.Literal("auth-token"), password: Schema.String }),
      }),
      Schema.Struct({
        source: Schema.Literal("raw"),
        document: Schema.Struct({ kind: Schema.String, password: Schema.String }),
      }),
    ]);
    const input = resultOptions(
      { source: "merged", document: { kind: "auth-token", password: "literalsecret77" } },
      resultSchema,
      ["auth-token", "literalsecret77"],
    );
    const whole = envelope(Effect.runSync(encodeCommandResult(input)));
    expect(whole.result).toEqual({
      source: "merged",
      document: { kind: "auth-token", password: REDACTED },
    });
    const projected = envelope(
      Effect.runSync(encodeCommandResult({ ...input, projectResultKeys: ["document"] })),
    );
    expect(projected.result).toEqual({ document: { kind: "auth-token", password: REDACTED } });
    const leaf = envelope(
      Effect.runSync(encodeCommandResult({ ...input, projectResultKeys: ["document.password"] })),
    );
    expect(leaf.result).toEqual({ document: { password: REDACTED } });
    const terminal = frame(
      Effect.runSync(encodeStreamResultFrame({ ...input, projectResultKeys: ["document"] })),
    );
    expect(terminal).toMatchObject({
      _tag: "result",
      envelope: { result: { document: { kind: "auth-token", password: REDACTED } } },
    });
  });

  test("a projection path into a masked field answers with the mask", () => {
    const resultSchema = Schema.Struct({
      document: Schema.Struct({ credentials: Schema.Struct({ password: Schema.String }) }),
    });
    const input = resultOptions(
      { document: { credentials: { password: "literalsecret77" } } },
      resultSchema,
      ["literalsecret77"],
    );
    const line = Effect.runSync(
      encodeCommandResult({ ...input, projectResultKeys: ["document.credentials.password.deeper"] }),
    );
    expect(envelope(line).result).toEqual({ document: { credentials: { password: REDACTED } } });
  });

  test("projecting a secret-named dynamic key answers with the mask, unknown keys still fail", () => {
    const resultSchema = Schema.Struct({
      document: Schema.Record(Schema.String, Schema.String),
    });
    const input = resultOptions(
      { document: { "api-token": "literalsecret77", name: "demo" } },
      resultSchema,
      ["literalsecret77"],
    );
    const line = Effect.runSync(encodeCommandResult({ ...input, projectResultKeys: ["document.api-token"] }));
    expect(envelope(line).result).toEqual({ document: { "api-token": REDACTED } });
    let failure: unknown;
    try {
      Effect.runSync(encodeCommandResult({ ...input, projectResultKeys: ["document.nme"] }));
    } catch (error) {
      failure = error;
    }
    expect(String(failure)).toContain("Unknown projection key");
    expect(String(failure)).not.toContain("api-token");
  });

  test("projecting a key masking renamed answers with the mask, never the original name", () => {
    const resultSchema = Schema.Struct({
      document: Schema.Record(Schema.String, Schema.Struct({ image: Schema.String })),
    });
    const input = resultOptions(
      { document: { "svc-literal-secret77": { image: "nginx" }, web: { image: "node" } } },
      resultSchema,
      ["literal-secret77"],
    );
    for (const keys of [["document.svc-literal-secret77"], ["document.svc-literal-secret77.image"]]) {
      const line = Effect.runSync(encodeCommandResult({ ...input, projectResultKeys: keys }));
      expect(line).not.toContain("literal-secret77");
      expect(envelope(line).result).toEqual({ document: { [REDACTED]: REDACTED } });
      const terminal = Effect.runSync(encodeStreamResultFrame({ ...input, projectResultKeys: keys }));
      expect(terminal).not.toContain("literal-secret77");
    }
  });

  test("json, yaml, stream frame, and built envelope agree on a projection", () => {
    const resultSchema = Schema.Union([
      Schema.Struct({
        source: Schema.Literal("merged"),
        document: Schema.Struct({ kind: Schema.Literal("auth-token"), password: Schema.String }),
      }),
      Schema.Struct({
        source: Schema.Literal("raw"),
        document: Schema.Struct({ kind: Schema.String, password: Schema.String }),
      }),
    ]);
    const input = {
      ...resultOptions(
        { source: "merged", document: { kind: "auth-token", password: "literalsecret77" } },
        resultSchema,
        ["auth-token", "literalsecret77"],
      ),
      projectResultKeys: ["document"],
    };
    const expected = { document: { kind: "auth-token", password: REDACTED } };
    expect(envelope(Effect.runSync(encodeCommandResult(input))).result).toEqual(expected);
    expect(Bun.YAML.parse(Effect.runSync(encodeCommandResult({ ...input, format: "yaml" })))).toMatchObject({
      result: expected,
    });
    expect(frame(Effect.runSync(encodeStreamResultFrame(input)))).toMatchObject({
      _tag: "result",
      envelope: { result: expected },
    });
    expect(Effect.runSync(buildCommandResultEnvelope(input)).result).toEqual(expected);
  });

  test("keeps literal projection keys", () => {
    const resultSchema = Schema.Struct({ kind: Schema.Literal("tooling"), message: Schema.String });
    const line = Effect.runSync(
      encodeCommandResult({
        ...resultOptions({ kind: "tooling", message: "tooling" }, resultSchema, ["tooling"]),
        projectResultKeys: ["kind"],
      }),
    );
    expect(envelope(line).result).toEqual({ kind: "tooling" });
  });

  test("keeps stream-frame literals in result and real-event frames", () => {
    const redactor = createRedactor("secrets", {
      values: ["result", "v4", "event", "task.detail", "stdout"],
    });
    const terminal = frame(
      Effect.runSync(
        encodeStreamResultFrame({
          ...resultOptions({ kind: "tooling" }, Schema.Struct({ kind: Schema.Literal("tooling") }), []),
          redactor,
        }),
      ),
    );
    expect(terminal).toMatchObject({ _tag: "result", envelope: { apiVersion: "v4" } });

    const event = {
      _tag: "task.detail",
      taskId: "task.detail",
      stream: "stdout",
      line: "stream output",
    } as const;
    const eventFrame = frame(
      Effect.runSync(
        encodeStreamEventFrame({
          event: event._tag,
          payload: event,
          payloadSchema: TaskDetailEvent,
          redactor,
        }),
      ),
    );
    expect(eventFrame).toEqual({
      _tag: "event",
      event: "task.detail",
      payload: { _tag: "task.detail", taskId: REDACTED, stream: "stdout", line: "stream output" },
    });
  });

  test("real lifecycle events narrow through the LandoEvent union", () => {
    const redactor = createRedactor("secrets", { values: ["task.detail", "stderr"] });
    const event = { _tag: "task.detail", taskId: "id", stream: "stderr", line: "line" } as const;
    const decoded = frame(
      Effect.runSync(
        encodeStreamEventFrame({
          event: "task.detail",
          payload: event,
          payloadSchema: LandoEvent,
          redactor,
        }),
      ),
    );
    expect(decoded).toEqual({
      _tag: "event",
      event: "task.detail",
      payload: { _tag: "task.detail", taskId: "id", stream: "stderr", line: "line" },
    });
  });
});

describe("runtime value redaction", () => {
  test("keeps runtime event literals while redacting free text and preserving shape", () => {
    const redactor = createRedactor("secrets", { values: ["task.detail", "stdout", "line-text"] });
    const event = {
      _tag: "task.detail",
      taskId: "line-text",
      stream: "stdout",
      line: "line-text",
      timestamp: "2026-10-30T00:00:00Z",
    };
    const redacted = redactValueWithPolicy(redactor, structuralRedaction(LandoEvent, "type"), event);
    expect(redacted).toEqual({
      _tag: "task.detail",
      stream: "stdout",
      taskId: REDACTED,
      line: REDACTED,
      timestamp: "2026-10-30T00:00:00Z",
    });
  });

  test("reusing one union policy across members keeps each member's own literals", () => {
    const redactor = createRedactor("secrets", {
      values: ["task.detail", "stdout", "stderr", "task.complete", "warn", "summary-text"],
    });
    const policy = structuralRedaction(LandoEvent, "type");
    const detail = (stream: "stdout" | "stderr") =>
      redactValueWithPolicy(redactor, policy, { _tag: "task.detail", taskId: "id", stream, line: "line" });
    const complete = redactValueWithPolicy(redactor, policy, {
      _tag: "task.complete",
      taskId: "id",
      summary: "summary-text",
      outcome: "warn",
    });

    expect(detail("stdout")).toMatchObject({ _tag: "task.detail", stream: "stdout", taskId: "id" });
    expect(complete).toMatchObject({ _tag: "task.complete", taskId: "id", outcome: "warn" });
    expect(complete).toMatchObject({ summary: REDACTED });
    expect(detail("stderr")).toMatchObject({ _tag: "task.detail", stream: "stderr" });
  });

  test("reuses array element nodes without losing tuple rest positions", () => {
    const redactor = createRedactor("secrets", { values: ["head", "a", "b", "tail"] });
    const array = structuralRedaction(Schema.Array(Schema.Literals(["a", "b"])));
    expect(redactValueWithPolicy(redactor, array, ["a", "b", "a"])).toEqual(["a", "b", "a"]);
    expect(redactValueWithPolicy(redactor, array, ["b"])).toEqual(["b"]);

    const tuple = Schema.TupleWithRest(Schema.Tuple([Schema.Literal("head")]), [
      Schema.Literals(["a", "b"]),
      Schema.Literal("tail"),
    ]);
    const rest = structuralRedaction(tuple);
    const full = ["head", "a", "b", "tail"];
    expect(redactValueWithPolicy(redactor, rest, full)).toEqual(full);
    expect(redactValueWithPolicy(redactor, rest, ["head", "a", "tail"])).toEqual(["head", "a", "tail"]);
  });

  test("narrowing never invokes an accessor discriminant", () => {
    const policy = structuralRedaction(LandoEvent, "type");
    let calls = 0;
    const readTag = () => {
      calls += 1;
      return "task.detail";
    };
    const value: Record<string, unknown> = { taskId: "id", stream: "stdout", line: "line" };
    Object.defineProperty(value, "_tag", { enumerable: true, get: readTag });
    expect(policy.child("taskId", value)?.stringIsExempt("id") ?? false).toBe(false);
    expect(calls).toBe(0);
  });

  test("keeps cyclic values from throwing", () => {
    const value: Record<string, unknown> = { _tag: "message.info", body: "body" };
    value.self = value;
    const redacted = redactValueWithPolicy(
      createRedactor("secrets"),
      structuralRedaction(LandoEvent, "type"),
      value,
    );
    expect(redacted).toMatchObject({ self: "[circular]" });
  });
});

test("the exported envelope policy compiles once per result schema", () => {
  const schema = Schema.Struct({ kind: Schema.Literal("tooling") });
  expect(commandResultEnvelopePolicy(schema)).toBe(commandResultEnvelopePolicy(schema));
});

describe("the secret-named-field rule under a compiled policy", () => {
  const redactor = createRedactor("secrets");

  test("masks an aliased object under the secret key that reaches it last", () => {
    // Given: an opaque position puts both keys on the same scope object.
    const policy = structuralRedaction(Schema.Unknown);
    const shared = { value: "hunter2" };
    // When
    const publicFirst = redactValueWithPolicy(redactor, policy, { ok: shared, password: shared });
    const secretFirst = redactValueWithPolicy(redactor, policy, { password: shared, ok: shared });
    // Then
    expect(publicFirst).toEqual({ ok: { value: "hunter2" }, password: REDACTED });
    expect(secretFirst).toEqual({ password: REDACTED, ok: { value: "hunter2" } });
  });

  test("drops a member that requires a property the value lacks", () => {
    // Given: only one member can decode each value, so neither the descriptor
    // annotation nor the plain struct's fields are ambiguous.
    const policy = structuralRedaction(
      Schema.Struct({ password: Schema.Union([SecretRef, Schema.Struct({ value: Schema.String })]) }),
    );
    // When
    const descriptor = redactValueWithPolicy(redactor, policy, {
      password: { _tag: "SecretRef", reference: "DB_PASSWORD" },
    });
    const plain = redactValueWithPolicy(redactor, policy, { password: { value: "hunter2" } });
    // Then
    expect(descriptor).toEqual({ password: { _tag: "SecretRef", reference: "DB_PASSWORD" } });
    expect(plain).toEqual({ password: { value: REDACTED } });
  });
});

describe("the NotCredential annotation", () => {
  test("keeps activation service names without exempting registered credential values", () => {
    const value = {
      app: "catalog-example",
      servicesStarted: [],
      credentialChanges: [
        { service: "db", family: "postgres", changedMembers: ["password"] },
        { service: "registered-value", family: "mysql", changedMembers: ["rootPassword"] },
      ],
    };
    const output = redactValueWithPolicy(redactor, structuralRedaction(StartAppResult), value);
    expect(output).toEqual({
      ...value,
      credentialChanges: [
        { service: "db", family: "postgres", changedMembers: ["password"] },
        { service: REDACTED, family: "mysql", changedMembers: ["rootPassword"] },
      ],
    });
  });
  const redactor = createRedactor("secrets", { values: ["registered-value"] });
  const notCredential = <T extends Schema.Top>(schema: T) =>
    schema.annotate({ [SchemaNotCredentialAnnotationId]: true });

  test("keeps an annotated secret-named string and masks an unannotated one", () => {
    // Given one position the schema proves holds a name and one it does not.
    const policy = structuralRedaction(
      Schema.Struct({
        defaultSecretStore: notCredential(Schema.String),
        secretAnswers: Schema.String,
      }),
    );
    // When
    const output = redactValueWithPolicy(redactor, policy, {
      defaultSecretStore: "1password",
      secretAnswers: "hunter2",
    });
    // Then
    expect(output).toEqual({ defaultSecretStore: "1password", secretAnswers: REDACTED });
  });

  test("still applies ordinary string redaction inside an annotated position", () => {
    // Given an annotated field whose text carries a registered value.
    const policy = structuralRedaction(Schema.Struct({ defaultSecretStore: notCredential(Schema.String) }));
    // When
    const output = redactValueWithPolicy(redactor, policy, {
      defaultSecretStore: "store-registered-value",
    });
    // Then
    expect(output).toEqual({ defaultSecretStore: `store-${REDACTED}` });
  });
});
