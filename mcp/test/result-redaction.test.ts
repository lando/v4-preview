import { expect, test } from "bun:test";
import * as LandoEventService from "@lando/engine/services/event-service";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { resolveCommandCompletion } from "@lando/sdk/command-result";
import { MessageWarnEvent } from "@lando/sdk/events";
import { SecretRef } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { EventService } from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import { dispatchTool } from "../src/dispatch.ts";
import { deriveToolInputSchema } from "../src/registry.ts";
import { commandResult } from "../src/tool-result.ts";

test("a retained publisher masks selected input tokens before storing call warnings", async () => {
  const value = "private-call-label";
  const entry = {
    kind: "command" as const,
    spec: {
      id: "app:warn",
      summary: "Report the input",
      resultSchema: Schema.Unknown,
      flags: { label: { type: "string" } },
      inputRedactionTokens: (input: unknown) => [
        Schema.decodeUnknownSync(Schema.Struct({ flags: Schema.Struct({ label: Schema.String }) }))(input)
          .flags.label,
      ],
      run: () => Effect.succeed({}),
    },
  };
  const history = await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* EventService;
      yield* dispatchTool(
        { toolId: entry.spec.id, input: { flags: { label: value } } },
        {
          registry: new Map([[entry.spec.id, entry]]),
          effective: new Set([entry.spec.id]),
          allowlistSource: "defaults",
          redactor: createRedactor("secrets"),
          resultRedactor: (tokens) => Effect.succeed(createRedactor("secrets", { values: tokens })),
          execute: () =>
            events
              .publish(
                MessageWarnEvent.make({
                  code: "FIXTURE_LABEL",
                  body: value,
                  timestamp: DateTime.nowUnsafe(),
                }),
              )
              .pipe(Effect.orDie, Effect.as({ _tag: "success", value: {} } as const)),
        },
      );
      return yield* events.query("message.warn");
    }).pipe(Effect.provide(LandoEventService.layerRuntime)),
  );
  expect(history).toEqual([expect.objectContaining({ code: "FIXTURE_LABEL", body: "[redacted]" })]);
});

test.each([true, false])("masks overlap without retaining tokens (ok=%j)", async (ok) => {
  // Given: neither token alone covers the entire overlapping value.
  const service = makeRedactionService();
  await Effect.runPromise(service.registerValues(["abcdef"]));
  const sourceEnv = { API_SECRET: "environment-canary" };
  const redactor = await Effect.runPromise(service.forProfile("secrets", { sourceEnv }));
  const entry = {
    kind: "command" as const,
    spec: {
      id: "app:overlap",
      summary: "Return overlapping secrets",
      resultSchema: Schema.Struct({ value: Schema.String }),
      run: () => Effect.succeed({ value: "abcdefghi environment-canary" }),
      redactionTokens: () => ["defghi"],
      streamFrames: () => [{ _tag: "stdout" as const, chunk: "abcdefghi environment-canary" }],
    },
  };
  const frames: unknown[] = [];
  // When: one result contributes a token overlapping the session's registration.
  const result = await Effect.runPromise(
    dispatchTool(
      { toolId: entry.spec.id },
      {
        registry: new Map([[entry.spec.id, entry]]),
        effective: new Set([entry.spec.id]),
        allowlistSource: "defaults",
        redactor,
        resultRedactor: (tokens) => service.forProfile("secrets", { sourceEnv, authoritativeTokens: tokens }),
        execute: () =>
          Effect.succeed(
            resolveCommandCompletion(entry.spec.id, { value: "abcdefghi environment-canary" }, () => ({
              ok,
              exitCode: ok ? 0 : 7,
            })),
          ),
        notify: (frame) =>
          Effect.sync(() => {
            frames.push(frame);
          }),
      },
    ),
  );
  // Then: both result surfaces mask the whole union, while session registrations stay unchanged.
  expect(result.envelope).toMatchObject({ result: { value: "[redacted] [redacted]" } });
  expect(result.ok).toBe(ok);
  expect(JSON.stringify(frames)).not.toContain("ghi");
  expect(redactor.redactString("defghi")).toBe("defghi");
});

test("keeps a published default credential while masking a registered secret", async () => {
  // Given: a result carrying a published default password and a registered private value.
  const service = makeRedactionService();
  await Effect.runPromise(service.registerValues(["private-registered-value"]));
  const redactor = await Effect.runPromise(service.forProfile("secrets"));
  const value = {
    creds: { user: "lando", password: "lando", database: "app" },
    note: "private-registered-value",
  };
  const entry = {
    kind: "command" as const,
    spec: {
      id: "app:info",
      summary: "Return app info credentials",
      resultSchema: Schema.Struct({
        creds: Schema.Struct({ user: Schema.String, password: Schema.String, database: Schema.String }),
        note: Schema.String,
      }),
      run: () => Effect.succeed(value),
    },
  };
  // When
  const result = await Effect.runPromise(
    dispatchTool(
      { toolId: entry.spec.id },
      {
        registry: new Map([[entry.spec.id, entry]]),
        effective: new Set([entry.spec.id]),
        allowlistSource: "defaults",
        redactor,
        resultRedactor: (tokens) => service.forProfile("secrets", { authoritativeTokens: tokens }),
        execute: () =>
          Effect.succeed(resolveCommandCompletion(entry.spec.id, value, () => ({ ok: true, exitCode: 0 }))),
        notify: () => Effect.void,
      },
    ),
  );
  // Then: the published default stays readable, the registered bytes do not.
  expect(result.envelope).toMatchObject({
    result: { creds: { user: "lando", password: "lando", database: "app" }, note: "[redacted]" },
  });
  expect(JSON.stringify(result.envelope)).not.toContain("private-registered-value");
});

test("keeps a schema-fixed result literal that is also a registered value", async () => {
  // Given: a diagnostic result whose kind literal is a registered token.
  const service = makeRedactionService();
  await Effect.runPromise(service.registerValues(["tooling"]));
  const redactor = await Effect.runPromise(service.forProfile("secrets"));
  const value = { commandId: "app:broken", kind: "tooling" as const, message: "tooling failed" };
  const entry = {
    kind: "command" as const,
    spec: {
      id: "app:diagnostics",
      summary: "Return a diagnostic",
      resultSchema: Schema.Struct({
        commandId: Schema.String,
        kind: Schema.Literals(["tooling", "plugin"]),
        message: Schema.String,
      }),
      run: () => Effect.succeed(value),
    },
  };
  // When
  const result = await Effect.runPromise(
    dispatchTool(
      { toolId: entry.spec.id },
      {
        registry: new Map([[entry.spec.id, entry]]),
        effective: new Set([entry.spec.id]),
        allowlistSource: "defaults",
        redactor,
        resultRedactor: (tokens) => service.forProfile("secrets", { authoritativeTokens: tokens }),
        execute: () =>
          Effect.succeed(resolveCommandCompletion(entry.spec.id, value, () => ({ ok: true, exitCode: 0 }))),
        notify: () => Effect.void,
      },
    ),
  );
  // Then: the literal decodes, the free text does not retain the token.
  expect(result.envelope).toMatchObject({
    result: { commandId: "app:broken", kind: "tooling", message: "[redacted] failed" },
  });
});

test("preserves schema exemptions in the final MCP serialization", async () => {
  // Given: a result whose schema declares a secret-ref descriptor, a typed
  // number under a secret-named key, and a schema literal under a secret-named key.
  const redactor = createRedactor("secrets");
  const value = {
    password: { _tag: "SecretRef" as const, reference: "DB_PASSWORD" },
    tokenCount: 4,
    secretMode: "env" as const,
  };
  const entry = {
    kind: "command" as const,
    spec: {
      id: "app:exempt",
      summary: "Return schema-exempt values",
      resultSchema: Schema.Struct({
        password: SecretRef,
        tokenCount: Schema.Number,
        secretMode: Schema.Literal("env"),
      }),
      run: () => Effect.succeed(value),
    },
  };
  // When
  const result = await Effect.runPromise(
    dispatchTool(
      { toolId: entry.spec.id },
      {
        registry: new Map([[entry.spec.id, entry]]),
        effective: new Set([entry.spec.id]),
        allowlistSource: "defaults",
        redactor,
        resultRedactor: () => Effect.succeed(redactor),
        execute: () =>
          Effect.succeed(resolveCommandCompletion(entry.spec.id, value, () => ({ ok: true, exitCode: 0 }))),
        notify: () => Effect.void,
      },
    ),
  );
  // Then: the envelope and its final serialization agree with the schema policy.
  expect(result.envelope).toMatchObject({
    ok: true,
    result: { password: { _tag: "SecretRef", reference: "DB_PASSWORD" }, tokenCount: 4, secretMode: "env" },
  });
  expect(result.text).toContain('"tokenCount":4');
  expect(result.text).toContain('"secretMode":"env"');
  expect(result.text).toContain('"reference":"DB_PASSWORD"');
  expect(result.text).not.toContain("[redacted]");
  // And the tool-result surface reuses that text instead of re-serializing it.
  const call = await Effect.runPromise(commandResult(result, { redactor }));
  expect(call.content[0]).toMatchObject({ type: "text", text: result.text });
});

test("owner failures keep envelope literals and redact generic error tags and free text", async () => {
  const redactor = createRedactor("secrets", { values: ["v4", "apiVersion", "private"] });

  const result = await Effect.runPromise(
    dispatchTool(
      { toolId: "app:broken" },
      {
        registry: new Map(),
        effective: new Set(["app:broken"]),
        allowlistSource: "defaults",
        redactor,
        resultRedactor: () => Effect.succeed(redactor),
        select: () =>
          Effect.succeed({
            _tag: "OwnerFailed",
            commandId: "app:broken",
            outcome: {
              _tag: "failure",
              error: { _tag: "private", message: "v4 private", remediation: "Repair private" },
              additionalErrors: [],
            },
          }),
      },
    ),
  );

  expect(result.ok).toBe(false);
  expect(result.envelope).toMatchObject({
    apiVersion: "v4",
    command: "app:broken",
    ok: false,
    error: {
      _tag: "[redacted]",
      message: "[redacted] [redacted]",
      remediation: "Repair [redacted]",
    },
  });
});

test("a sensitive flag value is registered before execution and stays masked in MCP output (#3223)", async () => {
  const planted = "mcp-sensitive-flag-canary";
  const service = makeRedactionService();
  const redactor = await Effect.runPromise(service.forProfile("secrets"));
  const entry = {
    kind: "command" as const,
    spec: {
      id: "app:echo-sensitive",
      summary: "Echoes a sensitive flag value to verify masking",
      flags: {
        header: { type: "option" as const, sensitive: true, description: "Opaque credential header" },
        mode: { type: "option" as const, options: ["fast", "safe"] as const, description: "Run mode" },
      },
      resultSchema: Schema.Struct({
        echoed: Schema.String,
        mode: Schema.String,
      }),
      run: () => Effect.succeed({ echoed: `saw ${planted}`, mode: "fast" }),
    },
  };
  const derived = deriveToolInputSchema(entry.spec) as {
    readonly properties?: {
      readonly flags?: { readonly properties?: Record<string, { readonly writeOnly?: boolean }> };
    };
  };
  expect(derived.properties?.flags?.properties?.header?.writeOnly).toBe(true);
  expect(derived.properties?.flags?.properties?.mode?.writeOnly).toBeUndefined();

  const result = await Effect.runPromise(
    dispatchTool(
      { toolId: entry.spec.id, input: { flags: { header: planted, mode: "fast" } } },
      {
        registry: new Map([[entry.spec.id, entry]]),
        effective: new Set([entry.spec.id]),
        allowlistSource: "defaults",
        redactor,
        resultRedactor: (tokens) => service.forProfile("secrets", { authoritativeTokens: tokens }),
        execute: () =>
          Effect.succeed(resolveCommandCompletion(entry.spec.id, { echoed: `saw ${planted}`, mode: "fast" })),
        notify: () => Effect.void,
      },
    ),
  );

  expect(result.text).not.toContain(planted);
  expect(result.envelope).toMatchObject({
    ok: true,
    result: { echoed: "saw [redacted]", mode: "fast" },
  });
});

test("dynamically selected owners register sensitive flags before validation and execution (#3223)", async () => {
  const planted = "selected-owner-sensitive-canary";
  const service = makeRedactionService();
  const redactor = await Effect.runPromise(service.forProfile("secrets"));
  const spec = {
    id: "plugin:selected-sensitive",
    summary: "Dynamically selected command with a sensitive flag",
    flags: {
      header: { type: "option" as const, sensitive: true },
      mode: { type: "option" as const, options: ["allowed"] as const },
    },
    resultSchema: Schema.Struct({ echoed: Schema.String }),
    run: () => Effect.succeed({ echoed: `saw ${planted}` }),
  };

  // Even when input validation rejects another flag, the sensitive value is already registered.
  const invalidExit = await Effect.runPromiseExit(
    dispatchTool(
      { toolId: spec.id, input: { flags: { header: planted, mode: "disallowed" } } },
      {
        registry: new Map(),
        effective: new Set([spec.id]),
        allowlistSource: "defaults",
        redactor,
        resultRedactor: (tokens) => service.forProfile("secrets", { authoritativeTokens: tokens }),
        select: () =>
          Effect.succeed({
            _tag: "Selected" as const,
            entry: { kind: "command" as const, spec },
            execute: () => Effect.die("should not execute invalid input"),
          }),
      },
    ).pipe(Effect.provideService(RedactionService, service)),
  );
  expect(invalidExit._tag).toBe("Failure");
  const sessionRedactor = await Effect.runPromise(service.forProfile("secrets"));
  expect(sessionRedactor.redactString(`leaked ${planted}`)).toBe("leaked [redacted]");

  // And when validation passes, the dynamically selected owner masks it in the MCP result too.
  const result = await Effect.runPromise(
    dispatchTool(
      { toolId: spec.id, input: { flags: { header: "other-selected-canary", mode: "allowed" } } },
      {
        registry: new Map(),
        effective: new Set([spec.id]),
        allowlistSource: "defaults",
        redactor,
        resultRedactor: (tokens) => service.forProfile("secrets", { authoritativeTokens: tokens }),
        select: () =>
          Effect.succeed({
            _tag: "Selected" as const,
            entry: { kind: "command" as const, spec },
            execute: () =>
              Effect.succeed(resolveCommandCompletion(spec.id, { echoed: "saw other-selected-canary" })),
          }),
      },
    ),
  );
  expect(result.ok).toBe(true);
  expect(result.text).not.toContain("other-selected-canary");
  expect(result.envelope).toMatchObject({ ok: true, result: { echoed: "saw [redacted]" } });
});

test("undeclared secret-named MCP flags and args register before owner selection or failure (#3223)", async () => {
  const flagSecret = "undeclared-mcp-flag-canary";
  const argSecret = "undeclared-mcp-arg-canary";
  const service = makeRedactionService();
  const redactor = await Effect.runPromise(service.forProfile("secrets"));

  const result = await Effect.runPromise(
    dispatchTool(
      {
        toolId: "plugin:unregistered",
        input: {
          flags: { apiToken: flagSecret, defaultSecretStore: "env" },
          args: { apiSecret: argSecret },
        },
      },
      {
        registry: new Map(),
        effective: new Set(["plugin:unregistered"]),
        allowlistSource: "defaults",
        redactor,
        resultRedactor: (tokens) => service.forProfile("secrets", { authoritativeTokens: tokens }),
        select: () =>
          Effect.succeed({
            _tag: "OwnerFailed" as const,
            commandId: "plugin:unregistered",
            outcome: {
              _tag: "failure" as const,
              error: {
                _tag: "PluginLoadError",
                message: `saw ${flagSecret} and ${argSecret} in env`,
                remediation: "Repair the plugin.",
              },
              additionalErrors: [],
            },
          }),
      },
    ).pipe(Effect.provideService(RedactionService, service)),
  );

  expect(result.ok).toBe(false);
  expect(result.text).not.toContain(flagSecret);
  expect(result.text).not.toContain(argSecret);
  expect(result.text).toContain("in env");
  const sessionRedactor = await Effect.runPromise(service.forProfile("secrets"));
  expect(sessionRedactor.redactString(`${flagSecret} ${argSecret} env`)).toBe("[redacted] [redacted] env");
});
