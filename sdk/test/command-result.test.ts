import { describe, expect, test } from "bun:test";
import {
  buildCommandResultEnvelope,
  encodeCommandResult,
  encodeStreamEventFrame,
  encodeStreamResultFrame,
  encodeStreamStderrFrame,
  encodeStreamStdoutFrame,
} from "@lando/sdk/command-result";
import { ComposeKeyRejectedError, LandofileVersionConstraintError } from "@lando/sdk/errors";
import { CommandResultEnvelope, type CommandTrace, StreamFrame } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Predicate, Schema } from "effect";

class ExampleTaggedError extends Schema.TaggedError<ExampleTaggedError>()("ExampleTaggedError", {
  message: Schema.String,
  remediation: Schema.optionalKey(Schema.String),
}) {}

const plainRedactor = createRedactor("secrets", { values: [] });
const sampleTrace: CommandTrace = {
  totalDurationMs: 10,
  spans: [
    {
      id: "root",
      name: "lando app:info",
      startOffsetMs: 0,
      durationMs: 10,
      status: "ok",
      attributes: { "lando.command.id": "app:info" },
    },
  ],
  droppedSpans: 0,
};
const EmptyResultSchema = Schema.Struct({});
const PersonResultSchema = Schema.Struct({
  name: Schema.String,
  age: Schema.optionalKey(Schema.Number),
});

const decodeEnvelope = (line: string) => Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(line));
const decodeFrame = (line: string) => Schema.decodeUnknownSync(StreamFrame)(JSON.parse(line));

const isRecord = (value: unknown): value is Record<string, unknown> => Predicate.isObjectOrArray(value);

const findProjectionError = (
  value: unknown,
  seen: Set<unknown> = new Set(),
): Record<string, unknown> | undefined => {
  if (!isRecord(value) || seen.has(value)) return undefined;
  seen.add(value);
  if (value._tag === "JsonProjectionError") return value;
  const nestedValues = [
    ...Object.values(value),
    ...Object.getOwnPropertySymbols(value).map((symbol) => Reflect.get(value, symbol)),
  ];
  for (const nested of nestedValues) {
    const found = findProjectionError(nested, seen);
    if (found !== undefined) return found;
  }
  return undefined;
};

const captureSync = (run: () => unknown): { readonly threw: unknown } | { readonly value: unknown } => {
  try {
    return { value: run() };
  } catch (error) {
    return { threw: error };
  }
};

describe("encodeCommandResult", () => {
  test("wraps a schema-encoded success result in a command envelope", () => {
    const line = Effect.runSync(
      encodeCommandResult({
        command: "app:info",
        resultSchema: Schema.Struct({ name: Schema.String }),
        outcome: { _tag: "success", value: { name: "demo" } },
        redactor: plainRedactor,
      }),
    );

    const envelope = decodeEnvelope(line);
    expect(envelope).toMatchObject({
      apiVersion: "v4",
      command: "app:info",
      ok: true,
      result: { name: "demo" },
      warnings: [],
      deprecations: [],
    });
    expect(envelope.error).toBeUndefined();
  });

  test("keeps redaction metadata out of JSON and stream results while masking secret data", () => {
    const secret = "private-exec-token";
    const options = {
      command: "app:exec",
      resultSchema: Schema.Struct({
        stdout: Schema.String,
        redactionTokens: Schema.Array(Schema.String),
      }),
      outcome: {
        _tag: "success" as const,
        value: { stdout: `path ${secret}`, redactionTokens: [secret] },
      },
      redactor: createRedactor("secrets", { values: [secret] }),
    };

    const envelope = decodeEnvelope(Effect.runSync(encodeCommandResult(options)));
    const yaml = Bun.YAML.parse(Effect.runSync(encodeCommandResult({ ...options, format: "yaml" }))) as {
      result: unknown;
    };
    const frame = decodeFrame(Effect.runSync(encodeStreamResultFrame(options)));
    expect(envelope.result).toEqual({ stdout: "path [redacted]" });
    expect(yaml.result).toEqual(envelope.result);
    expect(frame._tag).toBe("result");
    if (frame._tag !== "result") throw new Error("expected result frame");
    expect(frame.envelope.result).toEqual(envelope.result);
    expect(JSON.stringify(frame)).not.toContain(secret);
    expect(JSON.stringify(frame)).not.toContain("redactionTokens");
  });

  test("native exec's empty result schema keeps its output but drops redaction metadata", () => {
    const secret = "native-exec-secret";
    const options = {
      command: "app:exec",
      resultSchema: Schema.Struct({}),
      outcome: {
        _tag: "success" as const,
        value: {
          app: "drupal",
          service: "appserver",
          command: ["pwd"],
          exitCode: 0,
          stdout: `/app/${secret}\n`,
          stderr: "",
          redactionTokens: [secret],
        },
      },
      redactor: createRedactor("secrets", { values: [secret] }),
    };

    const frame = decodeFrame(Effect.runSync(encodeStreamResultFrame(options)));
    if (frame._tag !== "result") throw new Error("expected terminal result frame");
    expect(frame.envelope.result).toEqual({
      app: "drupal",
      service: "appserver",
      command: ["pwd"],
      exitCode: 0,
      stdout: "/app/[redacted]\n",
      stderr: "",
    });
    expect(JSON.stringify(frame)).not.toContain(secret);
    expect(JSON.stringify(frame)).not.toContain("redactionTokens");
  });

  test("omits redaction metadata from permissive result schemas", () => {
    const result = { stdout: "ok", redactionTokens: ["private-token"] };
    const envelope = Effect.runSync(
      buildCommandResultEnvelope({
        command: "app:exec",
        resultSchema: Schema.Unknown,
        outcome: { _tag: "success", value: result },
        redactor: plainRedactor,
      }),
    );

    expect(envelope.result).toEqual({ stdout: "ok" });
  });

  test("encodes no-payload command results as an empty object", () => {
    const line = Effect.runSync(
      encodeCommandResult({
        command: "meta:version",
        resultSchema: EmptyResultSchema,
        outcome: { _tag: "success", value: {} },
        redactor: plainRedactor,
      }),
    );

    const envelope = decodeEnvelope(line);
    expect(envelope.ok).toBe(true);
    expect(envelope.result).toEqual({});
  });

  test("wraps tagged failures in an ok:false envelope", () => {
    const line = Effect.runSync(
      encodeCommandResult({
        command: "app:start",
        resultSchema: EmptyResultSchema,
        outcome: {
          _tag: "failure",
          additionalErrors: [],
          error: new ExampleTaggedError({ message: "provider missing", remediation: "Run setup." }),
        },
        redactor: plainRedactor,
      }),
    );

    const envelope = decodeEnvelope(line);
    expect(envelope.ok).toBe(false);
    expect(envelope.result).toBeUndefined();
    expect(envelope.error).toEqual({
      _tag: "ExampleTaggedError",
      message: "provider missing",
      remediation: "Run setup.",
    });
  });

  test("preserves provenance-bearing version-constraint messages in normal and streaming failures", () => {
    const error = new LandofileVersionConstraintError({
      message:
        'The running Lando version 4.2.0 does not satisfy ">=5" from .lando.base.yml (base layer, order 0).',
      constraints: [{ range: ">=5", source: ".lando.base.yml", layer: "base", order: 0 }],
      runningVersion: "4.2.0",
      remediation: "Update Lando.",
    });
    const options = {
      command: "app:info",
      resultSchema: EmptyResultSchema,
      outcome: { _tag: "failure", error, additionalErrors: [] } as const,
      redactor: plainRedactor,
    };

    const envelope = decodeEnvelope(Effect.runSync(encodeCommandResult(options)));
    const frame = decodeFrame(Effect.runSync(encodeStreamResultFrame(options)));

    expect(envelope.error).toEqual({
      _tag: "LandofileVersionConstraintError",
      message:
        'The running Lando version 4.2.0 does not satisfy ">=5" from .lando.base.yml (base layer, order 0).',
      remediation: "Update Lando.",
      constraints: [{ range: ">=5", source: ".lando.base.yml", layer: "base", order: 0 }],
      runningVersion: "4.2.0",
    });
    expect(frame).toMatchObject({
      _tag: "result",
      envelope: { error: envelope.error },
    });
  });

  test("preserves Compose rejection context in the uniform tagged-error envelope", () => {
    const line = Effect.runSync(
      encodeCommandResult({
        command: "app:start",
        resultSchema: EmptyResultSchema,
        outcome: {
          _tag: "failure",
          additionalErrors: [],
          error: new ComposeKeyRejectedError({
            message: "Compose key deploy.replicas is rejected.",
            source: "/workspace/.lando.yml",
            service: "web",
            keyPath: "deploy.replicas",
            remediation: "Use the matrix remediation.",
          }),
        },
        redactor: plainRedactor,
      }),
    );

    const encoded = decodeEnvelope(line).error;
    expect(Object.keys(encoded ?? {}).sort()).toEqual([
      "_tag",
      "keyPath",
      "message",
      "remediation",
      "service",
      "source",
    ]);
    expect(encoded).toEqual({
      _tag: "ComposeKeyRejectedError",
      message: "Compose key deploy.replicas is rejected.",
      remediation: "Use the matrix remediation.",
      service: "web",
      source: "/workspace/.lando.yml",
      keyPath: "deploy.replicas",
    });
  });

  test("redacts secrets in success and failure envelopes", () => {
    const redactor = createRedactor("secrets", { values: ["topsecret"] });
    const success = Effect.runSync(
      encodeCommandResult({
        command: "app:info",
        resultSchema: Schema.Struct({ token: Schema.String }),
        outcome: { _tag: "success", value: { token: "topsecret" } },
        redactor,
      }),
    );
    const failure = Effect.runSync(
      encodeCommandResult({
        command: "app:start",
        resultSchema: EmptyResultSchema,
        outcome: { _tag: "failure", error: new Error("failed with topsecret"), additionalErrors: [] },
        redactor,
      }),
    );

    expect(success).toContain("[redacted]");
    expect(success).not.toContain("topsecret");
    expect(failure).toContain("[redacted]");
    expect(failure).not.toContain("topsecret");
    expect(decodeEnvelope(success).result).toEqual({ token: "[redacted]" });
    expect(decodeEnvelope(failure).error?.message).toBe("failed with [redacted]");
  });

  test("projects only requested result keys inside a success envelope", () => {
    const line = Effect.runSync(
      encodeCommandResult({
        command: "app:info",
        resultSchema: PersonResultSchema,
        outcome: { _tag: "success", value: { name: "ada", age: 36 } },
        redactor: plainRedactor,
        projectResultKeys: ["name"],
      }),
    );

    const envelope = decodeEnvelope(line);
    expect(envelope.ok).toBe(true);
    expect(envelope.result).toEqual({ name: "ada" });
    expect(Object.keys(envelope.result ?? {})).toEqual(["name"]);
  });

  test("preserves caller key order when projecting a success result", () => {
    const line = Effect.runSync(
      encodeCommandResult({
        command: "app:info",
        resultSchema: PersonResultSchema,
        outcome: { _tag: "success", value: { name: "ada", age: 36 } },
        redactor: plainRedactor,
        projectResultKeys: ["age", "name"],
      }),
    );

    expect(Object.keys(decodeEnvelope(line).result ?? {})).toEqual(["age", "name"]);
  });

  test("omits missing optional keys when projecting a success result", () => {
    const line = Effect.runSync(
      encodeCommandResult({
        command: "app:info",
        resultSchema: PersonResultSchema,
        outcome: { _tag: "success", value: { name: "ada" } },
        redactor: plainRedactor,
        projectResultKeys: ["name", "age"],
      }),
    );

    const envelope = decodeEnvelope(line);
    expect(envelope.ok).toBe(true);
    expect(envelope.result).toEqual({ name: "ada" });
    expect(Object.hasOwn(envelope.result ?? {}, "age")).toBe(false);
  });

  test("does not return a success envelope when a projection key is unknown", () => {
    const captured = captureSync(() =>
      Effect.runSync(
        encodeCommandResult({
          command: "app:info",
          resultSchema: PersonResultSchema,
          outcome: { _tag: "success", value: { name: "ada", age: 36 } },
          redactor: plainRedactor,
          projectResultKeys: ["nope"],
        }),
      ),
    );

    if ("value" in captured) {
      const envelope = decodeEnvelope(String(captured.value));
      expect(envelope.ok).toBe(false);
      expect(envelope.result).toBeUndefined();
      return;
    }

    const error = findProjectionError(captured.threw);
    expect(error?._tag).toBe("JsonProjectionError");
    expect(error?.reason).toBe("unknown_key");
    expect(error?.keys).toEqual(["nope"]);
    expect(error?.available).toEqual(["name", "age"]);
  });

  test("does not return a success envelope when projecting an empty schema", () => {
    const captured = captureSync(() =>
      Effect.runSync(
        encodeCommandResult({
          command: "meta:version",
          resultSchema: EmptyResultSchema,
          outcome: { _tag: "success", value: {} },
          redactor: plainRedactor,
          projectResultKeys: ["name"],
        }),
      ),
    );

    if ("value" in captured) {
      const envelope = decodeEnvelope(String(captured.value));
      expect(envelope.ok).toBe(false);
      expect(envelope.result).toBeUndefined();
      return;
    }

    const error = findProjectionError(captured.threw);
    expect(error?._tag).toBe("JsonProjectionError");
    expect(error?.reason).toBe("unknown_key");
    expect(error?.available).toEqual([]);
  });

  test("does not return a success envelope when a string result is projected", () => {
    const captured = captureSync(() =>
      Effect.runSync(
        encodeCommandResult({
          command: "app:info",
          resultSchema: Schema.String,
          outcome: { _tag: "success", value: "ada" },
          redactor: plainRedactor,
          projectResultKeys: ["name"],
        }),
      ),
    );

    if ("value" in captured) {
      const envelope = decodeEnvelope(String(captured.value));
      expect(envelope.ok).toBe(false);
      expect(envelope.result).toBeUndefined();
      return;
    }

    const error = findProjectionError(captured.threw);
    expect(error?._tag).toBe("JsonProjectionError");
    expect(error?.reason).toBe("non_object_result");
  });

  test("does not return a success envelope when an array result is projected", () => {
    const captured = captureSync(() =>
      Effect.runSync(
        encodeCommandResult({
          command: "app:info",
          resultSchema: Schema.Array(Schema.String),
          outcome: { _tag: "success", value: ["ada"] },
          redactor: plainRedactor,
          projectResultKeys: ["0"],
        }),
      ),
    );

    if ("value" in captured) {
      const envelope = decodeEnvelope(String(captured.value));
      expect(envelope.ok).toBe(false);
      expect(envelope.result).toBeUndefined();
      return;
    }

    const error = findProjectionError(captured.threw);
    expect(error?._tag).toBe("JsonProjectionError");
    expect(error?.reason).toBe("non_object_result");
  });

  test("ignores projectResultKeys on failure outcomes", () => {
    const line = Effect.runSync(
      encodeCommandResult({
        command: "app:start",
        resultSchema: PersonResultSchema,
        outcome: {
          _tag: "failure",
          additionalErrors: [],
          error: new ExampleTaggedError({ message: "provider missing", remediation: "Run setup." }),
        },
        redactor: plainRedactor,
        projectResultKeys: ["nope"],
      }),
    );

    const envelope = decodeEnvelope(line);
    expect(envelope.ok).toBe(false);
    expect(envelope.error?._tag).toBe("ExampleTaggedError");
    expect(envelope.result).toBeUndefined();
  });
});

describe("buildCommandResultEnvelope", () => {
  test("projects requested keys before wrapping the envelope", () => {
    const envelope = Effect.runSync(
      buildCommandResultEnvelope({
        command: "app:info",
        resultSchema: PersonResultSchema,
        outcome: { _tag: "success", value: { name: "ada", age: 36 } },
        redactor: plainRedactor,
        projectResultKeys: ["name"],
      }),
    );

    expect(envelope.ok).toBe(true);
    expect(envelope.result).toEqual({ name: "ada" });
  });
});

describe("StreamFrame encoders", () => {
  test("wraps a command envelope in a terminal result frame", () => {
    const line = Effect.runSync(
      encodeStreamResultFrame({
        command: "app:logs",
        resultSchema: Schema.Struct({ lines: Schema.Number }),
        outcome: { _tag: "success", value: { lines: 2 } },
        redactor: plainRedactor,
      }),
    );

    const frame = decodeFrame(line);
    expect(frame._tag).toBe("result");
    if (frame._tag !== "result") throw new Error("expected result frame");
    expect(frame.envelope).toMatchObject({
      apiVersion: "v4",
      command: "app:logs",
      ok: true,
      result: { lines: 2 },
      warnings: [],
      deprecations: [],
    });
  });

  test("projects requested keys on the terminal result envelope only", () => {
    const line = Effect.runSync(
      encodeStreamResultFrame({
        command: "app:info",
        resultSchema: PersonResultSchema,
        outcome: { _tag: "success", value: { name: "ada", age: 36 } },
        redactor: plainRedactor,
        projectResultKeys: ["name"],
      }),
    );

    const frame = decodeFrame(line);
    expect(frame._tag).toBe("result");
    if (frame._tag !== "result") throw new Error("expected result frame");
    expect(frame.envelope.ok).toBe(true);
    expect(frame.envelope.result).toEqual({ name: "ada" });
  });

  test("encodes event frames and redacts payload values", () => {
    const redactor = createRedactor("secrets", { values: ["super-secret"] });
    const line = Effect.runSync(
      encodeStreamEventFrame({
        event: "task.detail",
        payload: { line: "token=super-secret" },
        redactor,
      }),
    );

    expect(line).toContain("[redacted]");
    expect(line).not.toContain("super-secret");
    const frame = decodeFrame(line);
    expect(frame._tag).toBe("event");
    if (frame._tag !== "event") throw new Error("expected event frame");
    expect(frame.event).toBe("task.detail");
    expect((frame.payload as { readonly line?: string }).line).toContain("[redacted]");
    expect((frame.payload as { readonly line?: string }).line).not.toContain("super-secret");
  });

  test("encodes stdout and stderr chunk frames", () => {
    const stdout = decodeFrame(
      Effect.runSync(
        encodeStreamStdoutFrame({ chunk: "hello\n", service: "appserver", redactor: plainRedactor }),
      ),
    );
    const stderr = decodeFrame(
      Effect.runSync(encodeStreamStderrFrame({ chunk: "warn\n", redactor: plainRedactor })),
    );

    expect(stdout).toEqual({ _tag: "stdout", chunk: "hello\n", service: "appserver" });
    expect(stderr).toEqual({ _tag: "stderr", chunk: "warn\n" });
  });
});

describe("encodeCommandResult yaml serialization", () => {
  const secretRedactor = createRedactor("secrets", { values: ["super-secret"] });

  const bothFormats = (options: Parameters<typeof encodeCommandResult>[0]) => ({
    json: Effect.runSync(encodeCommandResult({ ...options, format: "json" })),
    yaml: Effect.runSync(encodeCommandResult({ ...options, format: "yaml" })),
    unspecified: Effect.runSync(encodeCommandResult(options)),
  });

  test("yaml parses to the same model as json for a success envelope", () => {
    const { json, yaml, unspecified } = bothFormats({
      command: "meta:version",
      resultSchema: PersonResultSchema,
      outcome: { _tag: "success", value: { name: "ada", age: 36 } },
      redactor: plainRedactor,
    });

    expect(unspecified).toBe(json);
    expect(yaml.endsWith("\n")).toBe(false);
    // A YAML document, not the JSON line: JSON parses as YAML, so shape matters.
    expect(yaml.startsWith("apiVersion: v4\n")).toBe(true);
    expect(Bun.YAML.parse(yaml)).toEqual(JSON.parse(json));
  });

  test("yaml parses to the same model as json for a failure envelope", () => {
    const { json, yaml } = bothFormats({
      command: "meta:version",
      resultSchema: EmptyResultSchema,
      outcome: {
        _tag: "failure",
        additionalErrors: [],
        error: new ExampleTaggedError({ message: "nope", remediation: "try again" }),
      },
      redactor: plainRedactor,
    });

    expect(yaml.startsWith("apiVersion: v4\n")).toBe(true);
    expect(Bun.YAML.parse(yaml)).toEqual(JSON.parse(json));
  });

  test("yaml carries projected keys and warnings exactly as json does", () => {
    const { json, yaml } = bothFormats({
      command: "meta:version",
      resultSchema: PersonResultSchema,
      outcome: { _tag: "success", value: { name: "ada", age: 36 } },
      redactor: plainRedactor,
      projectResultKeys: ["name"],
      warnings: [{ code: "example", message: "heads up" }],
    });

    const parsed = Bun.YAML.parse(yaml) as Record<string, unknown>;
    expect(yaml.startsWith("apiVersion: v4\n")).toBe(true);
    expect(parsed).toEqual(JSON.parse(json));
    expect(parsed.result).toEqual({ name: "ada" });
    expect(parsed.warnings).toEqual([{ code: "example", message: "heads up" }]);
  });

  test("yaml redacts the same values json redacts", () => {
    const { json, yaml } = bothFormats({
      command: "meta:version",
      resultSchema: PersonResultSchema,
      outcome: { _tag: "success", value: { name: "super-secret" } },
      redactor: secretRedactor,
    });

    expect(yaml).not.toContain("super-secret");
    expect(yaml).toContain('name: "[redacted]"');
    expect(Bun.YAML.parse(yaml)).toEqual(JSON.parse(json));
  });

  test("yaml honors the fallback envelope when the result cannot be encoded", () => {
    const { json, yaml } = bothFormats({
      command: "meta:version",
      resultSchema: PersonResultSchema,
      outcome: { _tag: "success", value: { name: 42 } },
      redactor: plainRedactor,
    });

    const parsed = Bun.YAML.parse(yaml) as Record<string, unknown>;
    expect(yaml.startsWith("apiVersion: v4\n")).toBe(true);
    expect(parsed).toEqual(JSON.parse(json));
    expect(parsed.ok).toBe(false);
  });

  test("yaml returns an encoding failure for malformed UTF-16", () => {
    const line = Effect.runSync(
      encodeCommandResult({
        command: "meta:version",
        resultSchema: PersonResultSchema,
        outcome: { _tag: "success", value: { name: "\ud800" } },
        warnings: [{ code: "test", message: "keep me" }],
        redactor: plainRedactor,
        format: "yaml",
      }),
    );
    expect(Bun.YAML.parse(line)).toMatchObject({
      ok: false,
      error: { _tag: "CommandResultEncodeError", message: expect.stringContaining("UTF-16") },
      warnings: [{ code: "test", message: "keep me" }],
    });
  });

  test("yaml reports omitted warnings when even the fallback cannot encode them", () => {
    const line = Effect.runSync(
      encodeCommandResult({
        command: "meta:version",
        resultSchema: PersonResultSchema,
        outcome: { _tag: "success", value: { name: "ada" } },
        warnings: [{ code: "test", message: "\ud800" }],
        redactor: plainRedactor,
        format: "yaml",
      }),
    );
    expect(Bun.YAML.parse(line)).toMatchObject({
      ok: false,
      error: { _tag: "CommandResultEncodeError", message: expect.stringContaining("UTF-16") },
      warnings: [{ code: "LANDO_WARNINGS_OMITTED", context: { omitted: "1" } }],
    });
  });

  test("stream result frames stay json regardless of the requested format", () => {
    const line = Effect.runSync(
      encodeStreamResultFrame({
        command: "app:exec",
        resultSchema: PersonResultSchema,
        outcome: { _tag: "success", value: { name: "ada" } },
        redactor: plainRedactor,
        format: "yaml",
      }),
    );

    expect(decodeFrame(line)._tag).toBe("result");
  });
});

describe("encodeCommandResult trace", () => {
  test("carries optional trace on success, failure, and stream result frames", () => {
    const success = decodeEnvelope(
      Effect.runSync(
        encodeCommandResult({
          command: "app:info",
          resultSchema: Schema.Struct({ name: Schema.String }),
          outcome: { _tag: "success", value: { name: "demo" } },
          redactor: plainRedactor,
          trace: sampleTrace,
        }),
      ),
    );
    expect(success.trace).toEqual(sampleTrace);

    const failure = decodeEnvelope(
      Effect.runSync(
        encodeCommandResult({
          command: "app:start",
          resultSchema: EmptyResultSchema,
          outcome: {
            _tag: "failure",
            additionalErrors: [],
            error: new ExampleTaggedError({ message: "boom" }),
          },
          redactor: plainRedactor,
          trace: sampleTrace,
        }),
      ),
    );
    expect(failure.ok).toBe(false);
    expect(failure.trace).toEqual(sampleTrace);

    const frame = decodeFrame(
      Effect.runSync(
        encodeStreamResultFrame({
          command: "app:info",
          resultSchema: Schema.Struct({ name: Schema.String }),
          outcome: { _tag: "success", value: { name: "demo" } },
          redactor: plainRedactor,
          trace: sampleTrace,
        }),
      ),
    );
    expect(frame._tag).toBe("result");
    if (frame._tag === "result") expect(frame.envelope.trace).toEqual(sampleTrace);
  });

  test("omits trace when not supplied", () => {
    const envelope = decodeEnvelope(
      Effect.runSync(
        encodeCommandResult({
          command: "app:info",
          resultSchema: Schema.Struct({ name: Schema.String }),
          outcome: { _tag: "success", value: { name: "demo" } },
          redactor: plainRedactor,
        }),
      ),
    );
    expect(envelope.trace).toBeUndefined();
  });

  test("preserves trace and command warnings on encode fallback failures", () => {
    const warning = { code: "FIXTURE_QUOTA_LOW", message: "Quota is nearly used.", context: { used: "95" } };
    const line = Effect.runSync(
      encodeCommandResult({
        command: "app:info",
        // Number cannot encode an object payload, forcing the encode fallback path.
        resultSchema: Schema.Number as Schema.Codec<unknown, unknown>,
        outcome: { _tag: "success", value: { name: "demo" } },
        redactor: plainRedactor,
        trace: sampleTrace,
        warnings: [warning],
      }),
    );
    const envelope = decodeEnvelope(line);
    expect(envelope.ok).toBe(false);
    expect(envelope.error?._tag).toBe("CommandResultEncodeError");
    expect(envelope.trace).toEqual(sampleTrace);
    expect(envelope.warnings).toEqual([warning]);
  });
});
