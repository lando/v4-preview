import { describe, expect, test } from "bun:test";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { makeLibraryRenderer } from "@lando/engine/runtime/bootstrap-layer-support";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import { EventService, type EventServiceShape, type LandoEvent, Renderer } from "@lando/sdk/services";
import { Context, Effect, Queue, Schema, Stream } from "effect";
import { type BuiltInCommandEntry, builtInEntryForSpec } from "../../src/cli/built-in-command-registry.ts";
import { ChildOutput, makeChildOutputPolicy } from "../../src/cli/child-output.ts";
import { execSpec } from "../../src/cli/command-specs/app-exec.ts";
import { makeEventCommandExecutor } from "../../src/cli/event-command-executor.ts";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec.ts";

type Harness = {
  readonly context: Context.Context<unknown>;
  readonly output: string[];
};

const makeHarness = (): Harness => {
  const output: string[] = [];
  const events: EventServiceShape = {
    publish: () => Effect.void,
    subscribe: () => Stream.empty,
    subscribeQueue: Effect.gen(function* () {
      const queue = yield* Queue.unbounded<LandoEvent>();
      yield* Effect.addFinalizer(() => Queue.shutdown(queue));
      return queue;
    }),
    waitFor: () => Effect.never,
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  };
  const renderer = {
    id: "plain",
    capabilities: RENDERER_CAPABILITIES_NONE,
    message: {
      info: (body: string) => Effect.sync(() => output.push(body)),
      warn: (body: string) => Effect.sync(() => output.push(body)),
      error: (body: string) => Effect.sync(() => output.push(body)),
    },
    output: {
      stdout: (chunk: string | Uint8Array) =>
        Effect.sync(() => output.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))),
      stderr: (chunk: string | Uint8Array) =>
        Effect.sync(() => output.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))),
      document: () => Effect.void,
    },
  } satisfies Context.Service.Shape<typeof Renderer>;
  const redaction = makeRedactionService();
  return {
    output,
    context: Context.make(Context.Service<unknown>("test/runtime"), {}).pipe(
      Context.add(EventService, events),
      Context.add(Renderer, renderer),
      Context.add(RedactionService, redaction),
    ),
  };
};

const withPlugin = (context: Context.Context<unknown>, spec: ExecutableCommandSpec) =>
  Context.add(context, PluginContributionGraph, {
    plugins: [],
    globalPlugins: [],
    certificateAuthorities: [],
    commands: [
      {
        id: spec.id,
        descriptor: { id: spec.id, summary: spec.summary ?? "Plugin command." },
        pluginName: "event-command-regression-plugin",
        source: "explicit",
        load: () => Promise.resolve(spec),
      },
    ],
    hostContext: Context.empty(),
  });

const builtInEntry = (spec: LandoCommandSpec): BuiltInCommandEntry => builtInEntryForSpec(spec);

describe("event command executor regressions", () => {
  test("plugin render receives ordered positional argv and redacted structured input", async () => {
    // Given
    const harness = makeHarness();
    const secrets = {
      flagOne: "flag-secret-one",
      flagTwo: "flag-secret-two",
      firstArg: "argument-secret-first",
      secondArg: "argument-secret-second",
      raw: "raw-argument-secret",
    } as const;
    let parsedArgv: ReadonlyArray<string> = [];
    const spec: ExecutableCommandSpec = {
      id: "example:nested:render",
      summary: "Render a nested command result.",
      namespace: "example",
      bootstrap: "plugins",
      flags: { token: { type: "option", multiple: true } },
      args: { first: { type: "option" }, rest: { type: "option", multiple: true } },
      strict: false,
      resultSchema: Schema.Unknown,
      run: (input) =>
        Effect.sync(() => {
          parsedArgv = input.parsedArgv;
          return input;
        }),
      render: ({ input }) =>
        Renderer.pipe(
          Effect.flatMap((renderer) =>
            renderer.output.stdout(
              JSON.stringify({ flags: input.flags, args: input.args, argv: input.argv }),
            ),
          ),
        ),
    };
    const context = withPlugin(harness.context, spec);

    // When
    const result = await Effect.runPromise(
      makeEventCommandExecutor(context, []).run({
        command: spec.id,
        flags: { token: [secrets.flagOne, secrets.flagTwo] },
        args: { first: secrets.firstArg, rest: [secrets.secondArg] },
        argv: ["--", secrets.raw],
        cwd: process.cwd(),
        redactionTokens: Object.values(secrets),
      }),
    );

    // Then
    expect(harness.output).toHaveLength(1);
    for (const secret of Object.values(secrets)) expect(harness.output[0]).not.toContain(secret);
    expect(harness.output[0]).toContain("[redacted]");
    expect(parsedArgv).toEqual([secrets.firstArg, secrets.secondArg, "--", secrets.raw]);
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  test("silent skips plugin render after successful execution", async () => {
    // Given
    const harness = makeHarness();
    let renderCalls = 0;
    const spec: ExecutableCommandSpec = {
      id: "example:nested:silent",
      summary: "Silence nested rendering.",
      namespace: "example",
      bootstrap: "plugins",
      resultSchema: Schema.Unknown,
      run: () => Effect.void,
      render: () =>
        Effect.sync(() => {
          renderCalls += 1;
        }),
    };

    // When
    await Effect.runPromise(
      makeEventCommandExecutor(withPlugin(harness.context, spec), []).run({
        command: spec.id,
        flags: {},
        args: {},
        argv: [],
        cwd: process.cwd(),
        silent: true,
      }),
    );

    // Then
    expect(renderCalls).toBe(0);
    expect(harness.output).toEqual([]);
  });

  test("built-in render redacts result-derived tokens", async () => {
    // Given
    const harness = makeHarness();
    const secret = "result-derived-secret";
    const spec = {
      id: "meta:test:result-redaction",
      summary: "Redact a result token.",
      namespace: "meta",
      bootstrap: "none",
      resultSchema: Schema.Unknown,
      run: (_input: unknown) => Effect.succeed({ secret }),
      redactionTokens: (result: unknown) =>
        typeof result === "object" && result !== null && "secret" in result ? [String(result.secret)] : [],
      render: (result: unknown) =>
        typeof result === "object" && result !== null && "secret" in result
          ? String(result.secret)
          : undefined,
    } satisfies LandoCommandSpec;

    // When
    await Effect.runPromise(
      makeEventCommandExecutor(harness.context, [builtInEntry(spec)]).run({
        command: spec.id,
        flags: {},
        args: {},
        argv: [],
        cwd: process.cwd(),
      }),
    );

    // Then
    expect(harness.output).toEqual(["[redacted]\n"]);
  });

  test("non-silent built-in rendering preserves host exit state while returning the spec exit code", async () => {
    // Given
    const harness = makeHarness();
    const result = { tool: "test", service: "app", exitCode: 17, stdout: "rendered\n", stderr: "" };
    const spec = {
      ...execSpec,
      id: "meta:test:exec-render-purity",
      namespace: "meta",
      bootstrap: "none",
      run: () => Effect.succeed(result),
    } satisfies LandoCommandSpec;
    const previousExitCode = process.exitCode;
    process.exitCode = 73;

    try {
      // When
      const embedded = await Effect.runPromise(
        makeEventCommandExecutor(harness.context, [builtInEntry(spec)]).run({
          command: spec.id,
          flags: {},
          args: {},
          argv: [],
          cwd: process.cwd(),
        }),
      );

      // Then
      expect(harness.output).toEqual(["rendered\n"]);
      expect(embedded.exitCode).toBe(17);
      expect(process.exitCode).toBe(73);
    } finally {
      process.exitCode = previousExitCode ?? 0;
    }
  });

  test("registers raw sensitive flag values before plugin flag parsing runs (#3223)", async () => {
    const harness = makeHarness();
    const planted = "event-step-sensitive-parse-canary";
    const spec: ExecutableCommandSpec = {
      id: "db:parse-sensitive",
      summary: "Rejects a sensitive flag during parse.",
      namespace: "db",
      bootstrap: "minimal",
      flags: {
        header: {
          type: "string",
          sensitive: true,
          parse: () => {
            throw new Error(`bad header ${planted}`);
          },
        },
      },
      args: {},
      resultSchema: Schema.Unknown,
      run: () => Effect.void,
    };
    const context = withPlugin(harness.context, spec);
    const exit = await Effect.runPromiseExit(
      makeEventCommandExecutor(context, []).run({
        command: spec.id,
        flags: { header: planted },
        args: {},
        argv: [],
        cwd: process.cwd(),
      }),
    );

    expect(exit._tag).toBe("Failure");
    const redaction = Context.get(harness.context, RedactionService);
    const redactor = await Effect.runPromise(redaction.forProfile("secrets"));
    expect(redactor.redactString(`leaked ${planted}`)).toBe("leaked [redacted]");

    // validate() also registers raw sensitive flag values into caller RedactionService before parse runs.
    const validateSecret = "event-step-validate-sensitive-canary";
    const callerRedaction = makeRedactionService();
    const validateExit = await Effect.runPromiseExit(
      (
        makeEventCommandExecutor(context, []).validate?.({
          command: spec.id,
          flags: { header: validateSecret },
          args: {},
          argv: [],
          cwd: process.cwd(),
        }) ?? Effect.void
      ).pipe(Effect.provideService(RedactionService, callerRedaction)),
    );
    expect(validateExit._tag).toBe("Failure");
    const callerRedactor = await Effect.runPromise(callerRedaction.forProfile("secrets"));
    expect(callerRedactor.redactString(`leaked ${validateSecret}`)).toBe("leaked [redacted]");
  });

  test("prefers live caller Renderer and RedactionService over minimal runtime defaults and suppresses output in machine mode (#3724)", async () => {
    const staleHarness = makeHarness();
    const minimalRuntimeContext = Context.add(staleHarness.context, Renderer, makeLibraryRenderer("plain"));
    const liveOutput: string[] = [];
    const liveRedaction = makeRedactionService();
    const outerSecret = "outer-invocation-secret-3724";
    await Effect.runPromise(liveRedaction.registerValues([outerSecret]));
    const liveRenderer = Renderer.of({
      id: "plain",
      capabilities: RENDERER_CAPABILITIES_NONE,
      message: {
        info: (body) => Effect.sync(() => liveOutput.push(body)),
        warn: (body) => Effect.sync(() => liveOutput.push(body)),
        error: (body) => Effect.sync(() => liveOutput.push(body)),
      },
      output: {
        stdout: (chunk) =>
          Effect.sync(() =>
            liveOutput.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)),
          ),
        stderr: (chunk) =>
          Effect.sync(() =>
            liveOutput.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)),
          ),
        document: () => Effect.void,
      },
    });
    const spec: LandoCommandSpec<{ readonly note: string }> = {
      id: "meta:event-render-live",
      summary: "Render a note through the active CLI renderer.",
      namespace: "meta",
      bootstrap: "none",
      flags: {},
      args: {},
      resultSchema: Schema.Struct({ note: Schema.String }),
      run: () => Effect.succeed({ note: `live note ${outerSecret}` }),
      render: (value) => value.note,
    };
    const executor = makeEventCommandExecutor(minimalRuntimeContext, [builtInEntry(spec)]);

    // Human CLI mode: live caller Renderer and RedactionService win over minimal library renderer defaults.
    await Effect.runPromise(
      executor.run({ command: spec.id, flags: {}, args: {}, argv: [], cwd: process.cwd() }).pipe(
        Effect.provideService(Renderer, liveRenderer),
        Effect.provideService(RedactionService, liveRedaction),
        Effect.provideService(
          ChildOutput,
          makeChildOutputPolicy({
            native: false,
            stdin: false,
            stream: () => Effect.succeed({ sink: { emit: () => Effect.void }, finish: () => Effect.void }),
          }),
        ),
      ),
    );
    expect(staleHarness.output).toEqual([]);
    expect(liveOutput).toEqual(["live note [redacted]\n"]);

    // Explicit non-library Renderer bound on runtimeContext stays authoritative over ambient defaults.
    const explicitExecutor = makeEventCommandExecutor(staleHarness.context, [builtInEntry(spec)]);
    await Effect.runPromise(
      explicitExecutor
        .run({ command: spec.id, flags: {}, args: {}, argv: [], cwd: process.cwd() })
        .pipe(
          Effect.provideService(Renderer, liveRenderer),
          Effect.provideService(RedactionService, liveRedaction),
        ),
    );
    expect(staleHarness.output).toEqual(["live note [redacted]\n"]);

    // Machine-stdout CLI mode (--format=json): human step presentation is suppressed to keep stdout pure.
    liveOutput.length = 0;
    await Effect.runPromise(
      executor
        .run({ command: spec.id, flags: {}, args: {}, argv: [], cwd: process.cwd() })
        .pipe(
          Effect.provideService(Renderer, liveRenderer),
          Effect.provideService(RedactionService, liveRedaction),
          Effect.provideService(
            ChildOutput,
            makeChildOutputPolicy({ native: false, stdin: false, stream: undefined }),
          ),
        ),
    );
    expect(liveOutput).toEqual([]);
  });
});
