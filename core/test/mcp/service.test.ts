import { describe, expect, test } from "bun:test";
import type { McpCommandEntry } from "@lando/mcp/registry";
import { McpRuntimeConfig, type McpRuntimeConfigShape, McpService } from "@lando/mcp/service";
import { MAX_OUTBOUND_QUEUED_BYTES } from "@lando/mcp/stdio-limits";
import { makeStdioClient, testAppGenerations } from "@lando/mcp/testing";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { NotImplementedError } from "@lando/sdk/errors";
import type { McpServeOptions } from "@lando/sdk/schema";
import {
  EventService,
  type EventServiceShape,
  HostEnvironment,
  type LandoEvent,
  RuntimeCwd,
  StreamFrameSink,
} from "@lando/sdk/services";
import { Effect, Fiber, Layer, Queue, Schema, Stdio, Stream } from "effect";
import { runCommandLifecycle } from "../../src/cli/command-lifecycle.ts";
import { versionSpec as typedVersionSpec } from "../../src/cli/command-specs/meta/version.ts";
import { MCP_BUILT_IN_COMMAND_FACTS } from "../../src/cli/commands/meta/mcp-registry";
import { EmptyResultSchema, type LandoCommandSpec } from "../../src/cli/spec/command-base.ts";
import { serviceLayer as mcpServiceLayer } from "../../src/mcp-command-executor.ts";

const versionSpec: LandoCommandSpec = typedVersionSpec;

const spec = (
  id: string,
  run: LandoCommandSpec["run"],
  extra: Partial<LandoCommandSpec> = {},
): LandoCommandSpec => ({
  id,
  summary: `${id} summary`,
  namespace: id.split(":")[0] as LandoCommandSpec["namespace"],
  bootstrap: "app",
  resultSchema: EmptyResultSchema,
  run,
  ...extra,
});

const redactionLayer = (values: ReadonlyArray<string> = []) =>
  Layer.effect(
    RedactionService,
    Effect.gen(function* () {
      const service = makeRedactionService();
      yield* service.registerValues(values);
      return service;
    }),
  );

const configLayer = (config: McpRuntimeConfigShape) =>
  Layer.succeed(McpRuntimeConfig, McpRuntimeConfig.of(config));

const serviceLayer = (config: McpRuntimeConfigShape, redactedValues: ReadonlyArray<string> = []) =>
  mcpServiceLayer.pipe(Layer.provide(Layer.mergeAll(configLayer(config), redactionLayer(redactedValues))));

const recordingEventLayer = (events: LandoEvent[]) => {
  const service: EventServiceShape = EventService.of({
    publish: (event) => Effect.sync(() => events.push(event)),
    subscribe: () => Stream.empty,
    subscribeQueue: Effect.gen(function* () {
      return yield* Queue.unbounded<LandoEvent>();
    }),
    waitFor: () => Effect.never,
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  });
  return Layer.succeed(EventService, service);
};

const dispatchAndCollectReplies = Effect.fnUntraced(
  function* ({
    options,
    toolId,
  }: {
    readonly config: McpRuntimeConfigShape;
    readonly options: McpServeOptions;
    readonly toolId: string;
    readonly redactedValues?: ReadonlyArray<string>;
  }) {
    const inmem = yield* makeStdioClient();
    const service = yield* McpService;
    const fiber = yield* service
      .serve(options)
      .pipe(Effect.provideService(Stdio.Stdio, inmem.stdio), Effect.forkScoped);
    yield* inmem.push({ toolId });
    while ((yield* inmem.replies).length < 1) yield* Effect.sleep("10 millis");
    const replies = yield* inmem.replies;
    yield* inmem.close;
    yield* Fiber.join(fiber);
    return replies;
  },
  Effect.scoped,
  (effect, { config, redactedValues = [] }) => Effect.provide(effect, serviceLayer(config, redactedValues)),
);

describe("McpService.catalog", () => {
  test("lists the effective allowlist as tools", async () => {
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [
        { kind: "command" as const, spec: spec("app:info", () => Effect.succeed({})) },
        { kind: "command" as const, spec: spec("app:destroy", () => Effect.succeed({})) },
      ],
      defaultAllowlist: ["app:info"],
      apps: testAppGenerations(),
    };
    const catalog = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* McpService;
        return yield* service.catalog();
      }).pipe(Effect.provide(serviceLayer(config))),
    );
    expect(catalog.tools.map((tool) => tool.toolId)).toEqual(["app:info"]);
  });

  test("lists tooling entries only when tooling is enabled and not denied", async () => {
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: spec("app:info", () => Effect.succeed({})) }],
      toolingEntries: [
        {
          kind: "tooling" as const,
          spec: spec("app:php", () => Effect.succeed({})),
        } satisfies McpCommandEntry,
      ],
      defaultAllowlist: ["app:info"],
      apps: testAppGenerations(),
    };

    const catalog = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* McpService;
        return yield* service.catalog({ tooling: true, deny: ["app:php"] });
      }).pipe(Effect.provide(serviceLayer(config))),
    );

    expect(catalog.tools.map((tool) => tool.toolId)).toEqual(["app:info"]);
  });
});

describe("McpService.serve", () => {
  test("dispatches real meta:version with stable nested lifecycle correlation", async () => {
    // Given: the production meta:version spec served beneath one outer meta:mcp invocation.
    const events: LandoEvent[] = [];
    const eventLayer = recordingEventLayer(events);
    const runtimeLayer = Layer.mergeAll(eventLayer, redactionLayer());
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: versionSpec }],
      defaultAllowlist: [versionSpec.id],
      apps: testAppGenerations(runtimeLayer),
    };
    const layer = Layer.mergeAll(eventLayer, redactionLayer(), serviceLayer(config));

    // When: MCP dispatches the real canonical program and the transport closes.
    const replies = await Effect.runPromise(
      Effect.gen(function* () {
        const inmem = yield* makeStdioClient();
        const service = yield* McpService;
        const fiber = yield* runCommandLifecycle(
          service.serve({ transport: "stdio" }).pipe(Effect.provideService(Stdio.Stdio, inmem.stdio)),
          {
            invocation: {
              commandId: "meta:mcp",
              argv: [],
              args: {},
              flags: {},
              cwd: "/workspace",
              invocationId: "outer-id",
            },
          },
        ).pipe(Effect.forkScoped);
        yield* inmem.push({ toolId: versionSpec.id });
        while ((yield* inmem.replies).length < 1) yield* Effect.sleep("10 millis");
        const observed = yield* inmem.replies;
        yield* inmem.close;
        yield* Fiber.join(fiber);
        return observed;
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    // Then: the inner lifecycle has one fresh id correlated to the stable outer id.
    expect(replies[0]).toMatchObject({ ok: true, result: { ok: true } });
    const lifecycle = events.filter((event) => event._tag.startsWith("cli-"));
    expect(lifecycle.map((event) => event._tag)).toEqual([
      "cli-meta:mcp-init",
      "cli-meta:version-init",
      "cli-meta:version-run",
      "cli-meta:mcp-run",
    ]);
    expect(lifecycle[0]).toMatchObject({ invocationId: "outer-id" });
    expect(lifecycle[0]?.parentInvocationId).toBeUndefined();
    expect(lifecycle[3]).toMatchObject({ invocationId: "outer-id" });
    expect(lifecycle[3]?.parentInvocationId).toBeUndefined();
    const nestedId = lifecycle[1]?.invocationId;
    expect(nestedId).toBeDefined();
    expect(nestedId).not.toBe("outer-id");
    expect(lifecycle[1]).toMatchObject({ invocationId: nestedId, parentInvocationId: "outer-id" });
    expect(lifecycle[2]).toMatchObject({ invocationId: nestedId, parentInvocationId: "outer-id" });
  });

  test("keeps nested init and error correlation stable when MCP canonical execution fails", async () => {
    // Given: a registered canonical program that fails with an existing tagged error.
    const events: LandoEvent[] = [];
    const eventLayer = recordingEventLayer(events);
    const runtimeLayer = Layer.mergeAll(eventLayer, redactionLayer());
    const failing = spec("app:info", () =>
      Effect.fail(
        new NotImplementedError({
          commandId: "app:info",
          message: "Fixture command failed.",
          remediation: "Use the successful fixture command.",
        }),
      ),
    );
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: failing }],
      defaultAllowlist: [failing.id],
      apps: testAppGenerations(runtimeLayer),
    };
    const layer = Layer.mergeAll(eventLayer, redactionLayer(), serviceLayer(config));

    // When: MCP executes the failing program beneath the outer invocation.
    const replies = await Effect.runPromise(
      Effect.gen(function* () {
        const inmem = yield* makeStdioClient();
        const service = yield* McpService;
        const fiber = yield* runCommandLifecycle(
          service.serve({ transport: "stdio" }).pipe(Effect.provideService(Stdio.Stdio, inmem.stdio)),
          {
            invocation: {
              commandId: "meta:mcp",
              argv: [],
              args: {},
              flags: {},
              cwd: "/workspace",
              invocationId: "outer-id",
            },
          },
        ).pipe(Effect.forkScoped);
        yield* inmem.push({ toolId: failing.id });
        while ((yield* inmem.replies).length < 1) yield* Effect.sleep("10 millis");
        const observed = yield* inmem.replies;
        yield* inmem.close;
        yield* Fiber.join(fiber);
        return observed;
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    // Then: the command failure is observable and correlated without failing the MCP transport.
    expect(replies[0]).toMatchObject({ ok: true, result: { ok: false } });
    const lifecycle = events.filter((event) => event._tag.startsWith("cli-"));
    expect(lifecycle.map((event) => event._tag)).toEqual([
      "cli-meta:mcp-init",
      "cli-app:info-init",
      "cli-app:info-error",
      "cli-meta:mcp-run",
    ]);
    const nestedId = lifecycle[1]?.invocationId;
    expect(nestedId).toBeDefined();
    expect(lifecycle[1]).toMatchObject({ invocationId: nestedId, parentInvocationId: "outer-id" });
    expect(lifecycle[2]).toMatchObject({ invocationId: nestedId, parentInvocationId: "outer-id" });
  });

  test("dispatches tooling entries when tooling is enabled", async () => {
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [],
      toolingEntries: [
        {
          kind: "tooling" as const,
          spec: spec("app:php", () => Effect.succeed({})),
        } satisfies McpCommandEntry,
      ],
      defaultAllowlist: [],
      apps: testAppGenerations(),
    };

    const replies = await Effect.runPromise(
      dispatchAndCollectReplies({
        config,
        options: { transport: "stdio", tooling: true },
        toolId: "app:php",
      }),
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ ok: true });
  });

  test("a built-in keeps its id from a same-id tooling task, as in CLI dispatch", async () => {
    const ran: string[] = [];
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [
        {
          kind: "command" as const,
          spec: spec("app:info", () =>
            Effect.sync(() => {
              ran.push("built-in");
              return {};
            }),
          ),
        },
      ],
      toolingEntries: [
        {
          kind: "tooling" as const,
          spec: spec("app:info", () =>
            Effect.sync(() => {
              ran.push("tooling");
              return {};
            }),
          ),
        },
      ],
      defaultAllowlist: ["app:info"],
      apps: testAppGenerations(),
    };

    const replies = await Effect.runPromise(
      dispatchAndCollectReplies({
        config,
        options: { transport: "stdio", tooling: true },
        toolId: "app:info",
      }),
    );

    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ ok: true });
    expect(ran).toEqual(["built-in"]);
  });

  test("rejects a denied tooling entry when tooling is enabled", async () => {
    let executed = false;
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [],
      toolingEntries: [
        {
          kind: "tooling" as const,
          spec: spec("app:php", () =>
            Effect.sync(() => {
              executed = true;
              return {};
            }),
          ),
        },
      ],
      defaultAllowlist: [],
      apps: testAppGenerations(),
    };

    const replies = await Effect.runPromise(
      dispatchAndCollectReplies({
        config,
        options: { transport: "stdio", tooling: true, deny: ["app:php"] },
        toolId: "app:php",
      }),
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ ok: false });
    expect(executed).toBe(false);
  });

  test("forwards live StreamFrameSink output as MCP notifications", async () => {
    const secret = "stream-secret";
    const streaming = spec("app:logs", () =>
      Effect.gen(function* () {
        const sink = yield* StreamFrameSink;
        yield* sink.emit({ kind: "record", _tag: "stdout", chunk: `line-one ${secret}`, service: "web" });
        return {};
      }),
    );
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: streaming } satisfies McpCommandEntry],
      defaultAllowlist: ["app:logs"],
      apps: testAppGenerations(),
    };

    const program = Effect.gen(function* () {
      const inmem = yield* makeStdioClient();
      const service = yield* McpService;
      const fiber = yield* service
        .serve({ transport: "stdio" })
        .pipe(Effect.provideService(Stdio.Stdio, inmem.stdio), Effect.forkScoped);
      yield* inmem.push({ toolId: "app:logs" });
      while ((yield* inmem.replies).length < 1) yield* Effect.sleep("10 millis");
      const notifications = yield* inmem.notifications;
      yield* inmem.close;
      yield* Fiber.join(fiber);
      return notifications;
    }).pipe(Effect.scoped, Effect.provide(serviceLayer(config, [secret])));

    const notifications = await Effect.runPromise(program);
    expect(notifications).toHaveLength(1);
    expect(JSON.stringify(notifications[0])).toContain("[redacted]");
    expect(JSON.stringify(notifications[0])).not.toContain(secret);
  });

  test("segments an oversized record and retains a bounded truncated final tail", async () => {
    // Given
    const streaming = spec("app:logs", () =>
      Effect.gen(function* () {
        const sink = yield* StreamFrameSink;
        yield* sink.emit({
          kind: "record",
          _tag: "stdout",
          chunk: "x".repeat(MAX_OUTBOUND_QUEUED_BYTES + 1),
        });
        return {};
      }),
    );
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: streaming } satisfies McpCommandEntry],
      defaultAllowlist: ["app:logs"],
      apps: testAppGenerations(),
    };

    // When
    const replies = await Effect.runPromise(
      dispatchAndCollectReplies({ config, options: { transport: "stdio" }, toolId: "app:logs" }),
    );

    // Then
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      ok: true,
      result: { ok: true, envelope: { output: { truncated: true } } },
    });
    expect(Buffer.byteLength(JSON.stringify(replies))).toBeLessThan(128 * 1024);
  });

  test("rejects a hostile live frame without invoking its getter", async () => {
    // Given
    let getterCalls = 0;
    const streaming = spec("app:logs", () =>
      Effect.gen(function* () {
        const sink = yield* StreamFrameSink;
        yield* sink.emit({
          kind: "record",
          _tag: "stdout",
          get chunk(): string {
            getterCalls += 1;
            return "not-read";
          },
        });
        return {};
      }),
    );
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: streaming } satisfies McpCommandEntry],
      defaultAllowlist: ["app:logs"],
      apps: testAppGenerations(),
    };

    // When
    const replies = await Effect.runPromise(
      dispatchAndCollectReplies({ config, options: { transport: "stdio" }, toolId: "app:logs" }),
    );

    // Then
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      ok: true,
      result: { ok: false, envelope: { error: { _tag: "McpTransportError" } } },
    });
    expect(getterCalls).toBe(0);
  });

  test("fails an aggregate oversized result and accepts the follow-up request", async () => {
    // Given
    let calls = 0;
    const command = spec(
      "app:info",
      () =>
        Effect.sync(() => {
          calls += 1;
          return { chunks: calls === 1 ? Array.from({ length: 1_100_000 }, () => 1_000_000) : [1] };
        }),
      { resultSchema: Schema.Struct({ chunks: Schema.Array(Schema.Number) }) },
    );
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: command } satisfies McpCommandEntry],
      defaultAllowlist: ["app:info"],
      apps: testAppGenerations(),
    };

    // When
    const replies = await Effect.runPromise(
      Effect.gen(function* () {
        const inmem = yield* makeStdioClient();
        const service = yield* McpService;
        const fiber = yield* service
          .serve({ transport: "stdio" })
          .pipe(Effect.provideService(Stdio.Stdio, inmem.stdio), Effect.forkScoped);
        yield* inmem.push({ toolId: "app:info" });
        while ((yield* inmem.replies).length < 1) yield* Effect.sleep("10 millis");
        yield* inmem.push({ toolId: "app:info" });
        while ((yield* inmem.replies).length < 2) yield* Effect.sleep("10 millis");
        const observed = yield* inmem.replies;
        yield* inmem.close;
        yield* Fiber.join(fiber);
        return observed;
      }).pipe(Effect.scoped, Effect.provide(serviceLayer(config))),
    );

    // Then
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({
      ok: true,
      result: { ok: false, envelope: { error: { _tag: "McpTransportError" } } },
    });
    expect(replies[1]).toMatchObject({ ok: true, result: { envelope: { result: { chunks: [1] } } } });
  });

  test("fails before retaining a canonical one-character secret expansion", async () => {
    // Given
    const command = spec("app:info", () => Effect.succeed({ note: "a".repeat(900_000) }), {
      resultSchema: Schema.Struct({ note: Schema.String }),
    });
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: command } satisfies McpCommandEntry],
      defaultAllowlist: ["app:info"],
      apps: testAppGenerations(),
    };

    // When
    const replies = await Effect.runPromise(
      dispatchAndCollectReplies({
        config,
        options: { transport: "stdio" },
        toolId: "app:info",
        redactedValues: ["a"],
      }),
    );

    // Then
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      ok: true,
      result: { ok: false, envelope: { error: { _tag: "McpTransportError" } } },
    });
  });

  test("rejects exotic result hooks without executing them", async () => {
    // Given
    let getterCalls = 0;
    let toJsonCalls = 0;
    const command = spec(
      "app:info",
      () =>
        Effect.succeed({
          get value(): string {
            getterCalls += 1;
            return "not-read";
          },
          toJSON: () => {
            toJsonCalls += 1;
            return { unsafe: true };
          },
        }),
      { resultSchema: Schema.Unknown },
    );
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: command } satisfies McpCommandEntry],
      defaultAllowlist: ["app:info"],
      apps: testAppGenerations(),
    };

    // When
    const replies = await Effect.runPromise(
      dispatchAndCollectReplies({ config, options: { transport: "stdio" }, toolId: "app:info" }),
    );

    // Then
    expect(replies[0]).toMatchObject({
      ok: true,
      result: { ok: false, envelope: { error: { _tag: "McpTransportError" } } },
    });
    expect(getterCalls).toBe(0);
    expect(toJsonCalls).toBe(0);
  });

  test("returns a failure envelope when a command dies", async () => {
    const dying = spec("app:info", () => Effect.die(new Error("boom")));
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: dying } satisfies McpCommandEntry],
      defaultAllowlist: ["app:info"],
      apps: testAppGenerations(),
    };

    const replies = await Effect.runPromise(
      dispatchAndCollectReplies({ config, options: { transport: "stdio" }, toolId: "app:info" }),
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ ok: true, result: { ok: false } });
  });

  test("resolves command runtime cwd from per-call appPath and captures session environment", async () => {
    const command = spec("app:info", () =>
      Effect.gen(function* () {
        return { cwd: yield* RuntimeCwd, marker: (yield* HostEnvironment)?.LANDO_PATH_PROBE };
      }),
    );
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env, LANDO_PATH_PROBE: "captured" },
      commandEntries: [{ kind: "command" as const, spec: command } satisfies McpCommandEntry],
      defaultAllowlist: ["app:info"],
      apps: testAppGenerations(Layer.succeed(RuntimeCwd, "/session-root")),
    };

    const program = Effect.gen(function* () {
      const inmem = yield* makeStdioClient();
      const service = yield* McpService;
      const fiber = yield* service
        .serve({ transport: "stdio" })
        .pipe(Effect.provideService(Stdio.Stdio, inmem.stdio), Effect.forkScoped);
      yield* inmem.push({ toolId: "app:info", input: { appPath: "/per-call-root" } });
      while ((yield* inmem.replies).length < 1) yield* Effect.sleep("10 millis");
      const replies = yield* inmem.replies;
      yield* inmem.close;
      yield* Fiber.join(fiber);
      return replies;
    }).pipe(Effect.scoped, Effect.provide(serviceLayer(config)));

    const replies = await Effect.runPromise(program);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      ok: true,
      result: { envelope: { ok: true, result: { cwd: "/per-call-root", marker: "captured" } } },
    });
  });

  test("caps concurrency at mcp.maxConcurrent", async () => {
    let active = 0;
    let maxActive = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocking = spec("app:exec", () =>
      Effect.gen(function* () {
        active += 1;
        maxActive = Math.max(maxActive, active);
        yield* Effect.promise(() => gate);
        active -= 1;
        return {};
      }),
    );
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: blocking } satisfies McpCommandEntry],
      defaultAllowlist: ["app:exec"],
      apps: testAppGenerations(),
    };

    const program = Effect.gen(function* () {
      const inmem = yield* makeStdioClient();
      const service = yield* McpService;
      const fiber = yield* service
        .serve({ transport: "stdio", maxConcurrent: 2 })
        .pipe(Effect.provideService(Stdio.Stdio, inmem.stdio), Effect.forkScoped);
      for (let index = 0; index < 5; index += 1) yield* inmem.push({ toolId: "app:exec" });
      yield* Effect.sleep("80 millis");
      const observedMax = maxActive;
      const observedActive = active;
      release();
      while ((yield* inmem.replies).length < 5) yield* Effect.sleep("10 millis");
      const replies = yield* inmem.replies;
      yield* inmem.close;
      yield* Fiber.join(fiber);
      return { observedMax, observedActive, replies: replies.length };
    }).pipe(Effect.scoped, Effect.provide(serviceLayer(config)));

    const outcome = await Effect.runPromise(program);
    expect(outcome.observedMax).toBe(2);
    expect(outcome.observedActive).toBe(2);
    expect(outcome.replies).toBe(5);
  });

  test("interrupts and finalizes in-flight calls when the session is terminated", async () => {
    let finalized = false;
    const hanging = spec("app:exec", () =>
      Effect.never.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            finalized = true;
          }),
        ),
      ),
    );
    const config: McpRuntimeConfigShape = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      cwd: process.cwd(),
      env: { ...process.env },
      commandEntries: [{ kind: "command" as const, spec: hanging } satisfies McpCommandEntry],
      defaultAllowlist: ["app:exec"],
      apps: testAppGenerations(),
    };

    const program = Effect.gen(function* () {
      const inmem = yield* makeStdioClient();
      const service = yield* McpService;
      const fiber = yield* service
        .serve({ transport: "stdio" })
        .pipe(Effect.provideService(Stdio.Stdio, inmem.stdio), Effect.forkScoped);
      yield* inmem.push({ toolId: "app:exec" });
      yield* Effect.sleep("50 millis");
      // Stdin EOF would drain the call; terminating the session abandons it.
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.scoped, Effect.provide(serviceLayer(config)));

    await Effect.runPromise(program);
    expect(finalized).toBe(true);
  });
});
