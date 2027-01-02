import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { builtInEventCommands, bundledPluginModules } from "@lando/engine/composition";
import { runAppEvent, runPostAppEvent } from "@lando/engine/operations/events";
import { withProjectEvents } from "@lando/engine/planner/effective-events";
import { attachEffectiveTooling } from "@lando/engine/planner/effective-tooling";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { PluginManifestResolution, resolvePluginManifests } from "@lando/engine/plugins/manifest-resolution";
import { ProjectApprovals } from "@lando/engine/project-approval/authorize";
import { SCRATCH_EXTENSION_KEY } from "@lando/engine/scratch-app/identity";
import { EventCommandExecutor } from "@lando/engine/services/event-command-executor";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { makeShellRunnerService } from "@lando/engine/services/shell-runner";
import { approveProjectPlugins, projectPluginServices } from "@lando/engine/testing/project-plugins";
import { withResolvedCwd } from "@lando/landofile/app-resolution";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { annotateFailureRole, failureOutcomeFromCause } from "@lando/sdk/command-result";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import { AbsolutePath, AppId, type AppPlan, PluginManifest, ProviderId } from "@lando/sdk/schema";
import {
  CommandStop,
  EnvironmentValueResolver,
  EventService,
  type EventServiceShape,
  InteractionService,
  type LandoEvent,
  PathsService,
  ProcessRunner,
  type ProcessSpawnOptions,
  Renderer,
  RuntimeCwd,
  RuntimeProviderRegistry,
  ShellRunner,
  StreamFrameSink,
  ToolingEngine,
  type ToolingInvocation,
} from "@lando/sdk/services";
import { makeAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { prepareDumpFile } from "@lando/sql/dump-file";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Context, Effect, Exit, Layer, Queue, Schema, Stream } from "effect";
import { formatBugReport } from "../../src/cli/bug-report.ts";
import {
  type BuiltInCommandEntry,
  builtInCommandEntries,
  builtInEntryForSpec,
} from "../../src/cli/built-in-command-registry.ts";
import { makeNestedCommandInvocation, runCommandLifecycle } from "../../src/cli/command-lifecycle.ts";
import { metaBunSpec, metaXSpec } from "../../src/cli/command-specs/meta-basic.ts";
import { metaRecipesValidateSpec } from "../../src/cli/command-specs/meta-recipes.ts";
import { makeEventCommandExecutor } from "../../src/cli/event-command-executor.ts";
import { validateEventCommandInput } from "../../src/cli/event-command-input.ts";
import { invokeOperation } from "../../src/cli/operations.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";
import { ResultTerminal } from "../../src/cli/result-terminal.ts";
import { extractSpecParsedArgv } from "../../src/cli/spec/command-boundary.ts";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec.ts";
import { Args, Flags } from "../../src/cli/spec/metadata.ts";
import { hostPlugins } from "../../src/recipes/candidate-lint.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { processRunnerFor } from "../_support/process-runner.ts";
import { withEnvVar } from "../_support/temp-cwd.ts";
import { environmentResolverLayer } from "../_support/value-contracts.ts";

class EventCommandTestError extends Schema.TaggedError<EventCommandTestError>()("EventCommandTestError", {
  message: Schema.String,
}) {}

interface Harness {
  readonly context: Context.Context<unknown>;
  readonly events: LandoEvent[];
  readonly presentation: string[];
}

const makeHarness = (
  runner = Effect.runSync(ProcessRunner.pipe(Effect.provide(BunProcessRunner.layer))),
): Harness => {
  const events: LandoEvent[] = [];
  const presentation: string[] = [];
  const eventService: EventServiceShape = {
    publish: (event) => Effect.sync(() => events.push(event)),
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
      info: (body: string) => Effect.sync(() => presentation.push(`info:${body}`)),
      warn: (body: string) => Effect.sync(() => presentation.push(`warn:${body}`)),
      error: (body: string) => Effect.sync(() => presentation.push(`error:${body}`)),
    },
    output: {
      stdout: (chunk: string | Uint8Array) =>
        Effect.sync(() =>
          presentation.push(`stdout:${typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)}`),
        ),
      stderr: (chunk: string | Uint8Array) =>
        Effect.sync(() =>
          presentation.push(`stderr:${typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)}`),
        ),
      document: () => Effect.void,
    },
  } satisfies Context.Service.Shape<typeof Renderer>;
  const redaction = makeRedactionService();
  const resolver = Context.get(
    Effect.runSync(Effect.scoped(Layer.build(environmentResolverLayer({}, redaction)))),
    EnvironmentValueResolver,
  );
  return {
    events,
    presentation,
    context: Context.make(Context.Service<unknown>("test/runtime"), {}).pipe(
      Context.add(EventService, eventService),
      Context.add(Renderer, renderer),
      Context.add(RedactionService, redaction),
      Context.add(EnvironmentValueResolver, resolver),
      Context.add(PrivateFileAccessService, ownerOnlyFileAccess),
      Context.add(ProcessRunner, runner),
      Context.add(
        ShellRunner,
        makeShellRunnerService(
          () => {
            throw new TypeError("Interactive shell IO was not expected in this test.");
          },
          ownerOnlyFileAccess,
          runner,
        ),
      ),
    ),
  };
};

const entryFor = (
  spec: LandoCommandSpec,
  metadata: {
    readonly flags?: NonNullable<LandoCommandSpec["flags"]>;
    readonly args?: NonNullable<LandoCommandSpec["args"]>;
  } = {},
): BuiltInCommandEntry =>
  builtInEntryForSpec({
    ...spec,
    flags: metadata.flags ?? {},
    args: metadata.args ?? {},
  });

const executorFor = (entry: BuiltInCommandEntry, harness: Harness) =>
  makeEventCommandExecutor(harness.context, [entry]);

const testSpec = (run: LandoCommandSpec["run"]): LandoCommandSpec => ({
  id: "meta:test:event-command",
  summary: "Test event command.",
  namespace: "meta",
  bootstrap: "none",
  resultSchema: Schema.Unknown,
  run,
});

const eventPlan = (): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("nested-event-command"),
    name: "nested-event-command",
    slug: "nested-event-command",
    root: AbsolutePath.make("/workspace/demo"),
    services: {},
  });

describe("EventCommandExecutorLayer.layer", () => {
  test.each(["pre-start", "post-start", "post-rebuild"] as const)(
    "refuses credential apply declared in %s even with yes",
    async (event) => {
      const harness = makeHarness();
      const plan = withProjectEvents(eventPlan(), {
        [event]: [{ lando: "db:creds:apply", flags: { yes: true } }],
      });
      const exit = await Effect.runPromiseExit(
        runAppEvent(plan, event).pipe(
          Effect.provideService(EventCommandExecutor, makeEventCommandExecutor(harness.context)),
          Effect.provide(harness.context),
        ),
      );
      expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({
        _tag: "LandofileEventStepFailedError",
        event,
        kind: "command",
        message: expect.stringContaining("Database credential changes cannot run"),
        outputTail: "",
        remediation: expect.stringContaining("Run `lando db:creds:apply` directly"),
      });
    },
  );

  test("an event step that names a native-only command says what to run instead", async () => {
    const harness = makeHarness();
    const plan = withProjectEvents(eventPlan(), { "post-start": [{ lando: "meta:setup" }] });
    const error = await Effect.runPromise(
      Effect.flip(runAppEvent(plan, "post-start")).pipe(
        Effect.provideService(
          EventCommandExecutor,
          makeEventCommandExecutor(harness.context, builtInCommandEntries),
        ),
        Effect.provide(harness.context),
      ),
    );
    expect(error).toMatchObject({
      _tag: "LandofileEventStepFailedError",
      message: expect.stringContaining("Command meta:setup cannot run through an embedded command event."),
      remediation: "Run `lando setup` through the native CLI.",
    });
  });

  test.each(["app:exec", "db:import"])(
    "a scratch event cannot rediscover the source app through %s",
    async (command) => {
      const graph = PluginContributionGraph.of({
        plugins: [],
        globalPlugins: [],
        certificateAuthorities: [],
        hostContext: Context.empty(),
        commands: [
          {
            id: "db:import",
            pluginName: "@example/db",
            source: "explicit",
            descriptor: { id: "db:import", summary: "Import a dump." },
            load: async () => ({
              id: "db:import",
              summary: "Import a dump.",
              namespace: "db",
              bootstrap: "app",
              resultSchema: Schema.Unknown,
              run: () => Effect.die("must not run"),
            }),
          },
        ],
      });
      const executor = makeEventCommandExecutor(
        Context.add(makeHarness().context, PluginContributionGraph, graph),
        builtInCommandEntries,
      );
      const plan = {
        ...eventPlan(),
        extensions: { [SCRATCH_EXTENSION_KEY]: { projectRoot: "/workspace/source" } },
      };
      const input = { command, flags: {}, args: {}, argv: [], cwd: "/workspace/source", plan };
      for (const attempt of [executor.validate?.(input) ?? Effect.void, executor.run(input)]) {
        const error = await Effect.runPromise(Effect.flip(attempt));
        expect(error).toMatchObject({
          _tag: "ToolingCompileError",
          message: expect.stringContaining("scratch event"),
          remediation: expect.stringContaining("cmd step"),
        });
      }
    },
  );

  test("refuses each built-in that lint reports as refused, with the same text", async () => {
    // Given
    const executor = makeEventCommandExecutor(makeHarness().context, builtInCommandEntries);
    const { refused } = builtInEventCommands();
    const scratchCommands = builtInCommandEntries.filter(({ meta }) => meta.bootstrap === "scratch");
    expect([...refused.keys()]).toEqual(
      expect.arrayContaining(["meta:setup", "meta:events:follow", ...scratchCommands.map(({ id }) => id)]),
    );
    for (const [command, refusal] of refused) {
      const input = { command, flags: {}, args: {}, argv: [], cwd: "/workspace/demo" };
      for (const attempt of [executor.validate?.(input) ?? Effect.void, executor.run(input)]) {
        // When
        const error = await Effect.runPromise(Effect.flip(attempt));
        // Then
        expect(error).toMatchObject({
          _tag: "NotImplementedError",
          commandId: command,
          message: refusal.message,
          remediation: refusal.remediation,
        });
      }
    }
  }, 15_000);

  test.each([
    { isTTY: true, columns: 37, colorMode: "never" as const },
    { isTTY: false, columns: 37, colorMode: "always" as const },
  ])("renders with retained result terminal facts (%j)", async (terminal) => {
    const harness = makeHarness();
    const spec = {
      ...testSpec(() => Effect.succeed("done")),
      render: (
        _value: unknown,
        _input: unknown,
        ctx?: {
          readonly isTTY: boolean;
          readonly columns: number | undefined;
          readonly colorMode: string;
        },
      ) => `${ctx?.isTTY}:${ctx?.columns}:${ctx?.colorMode}`,
    } satisfies LandoCommandSpec;
    const context = harness.context.pipe(Context.add(ResultTerminal, terminal));
    const executor = makeEventCommandExecutor(context, [entryFor(spec)]);
    await Effect.runPromise(
      executor.run({
        command: spec.id,
        flags: {},
        args: {},
        argv: [],
        cwd: "/workspace/demo",
      }),
    );
    expect(harness.presentation).toContain(`stdout:${terminal.isTTY}:37:${terminal.colorMode}\n`);
  });

  test("a nested command inherits the stop its caller's host requested", async () => {
    // Given a nested command whose only end is a stop request, run by a caller whose host requested one.
    const harness = makeHarness();
    const spec = testSpec(() =>
      CommandStop.pipe(
        Effect.flatMap((stop) => stop.requested),
        Effect.as("stopped"),
      ),
    );
    const executor = makeEventCommandExecutor(harness.context, [entryFor(spec)]);
    // When the event step runs it.
    const result = await Effect.runPromise(
      executor
        .run({ command: spec.id, flags: {}, args: {}, argv: [], cwd: "/workspace/demo" })
        .pipe(Effect.provideService(CommandStop, { requested: Effect.void })),
    );
    // Then the nested command returns its normal result instead of running forever.
    expect(result.exitCode).toBe(0);
  });

  test("retains the executor when a canonical command enters another command-backed lifecycle event", async () => {
    // Given
    const harness = makeHarness();
    const plan = withProjectEvents(
      { ...eventPlan(), root: AbsolutePath.make(tmpdir()) },
      { "pre-stop": [{ lando: "meta:test:second" }] },
    );
    let secondRan = false;
    const first = {
      ...testSpec(() =>
        runAppEvent(plan, "pre-stop").pipe(Effect.provideService(ProjectApprovals, () => Effect.void)),
      ),
      id: "meta:test:first",
    } satisfies LandoCommandSpec;
    const second = {
      ...testSpec(() =>
        Effect.sync(() => {
          secondRan = true;
        }),
      ),
      id: "meta:test:second",
    } satisfies LandoCommandSpec;
    const executor = makeEventCommandExecutor(harness.context, [entryFor(first), entryFor(second)]);

    // When
    await Effect.runPromise(
      executor.run({
        command: first.id,
        flags: {},
        args: {},
        argv: [],
        cwd: String(plan.root),
      }),
    );

    // Then
    expect(secondRan).toBe(true);
    const firstInit = harness.events.find((event) => event._tag === "cli-meta:test:first-init");
    const secondInit = harness.events.find((event) => event._tag === "cli-meta:test:second-init");
    expect(secondInit?.parentInvocationId).toBe(firstInit?.invocationId);
  });

  test("publishes a correlated nested command lifecycle", async () => {
    // Given
    const harness = makeHarness();
    const executor = executorFor(entryFor(testSpec(() => Effect.succeed("done"))), harness);
    const outerInvocation = yieldInvocation("app:start", "/workspace/demo");

    // When
    await Effect.runPromise(
      runCommandLifecycle(
        executor.run({
          command: "meta:test:event-command",
          flags: {},
          args: {},
          argv: [],
          cwd: "/workspace/demo",
        }),
        { invocation: outerInvocation },
      ).pipe(Effect.provide(harness.context)),
    );

    // Then
    const outerInit = harness.events.find((event) => event._tag === "cli-app:start-init");
    const nestedInit = harness.events.find((event) => event._tag === "cli-meta:test:event-command-init");
    expect(nestedInit?.parentInvocationId).toBe(outerInit?.invocationId);
  });

  test("returns and publishes the target success exit code", async () => {
    // Given
    const harness = makeHarness();
    const spec = {
      ...testSpec(() => Effect.succeed({ exitCode: 7 })),
      completion: () => ({ ok: false, exitCode: 7 }),
    } satisfies LandoCommandSpec;

    // When
    const result = await Effect.runPromise(
      executorFor(entryFor(spec), harness).run({
        command: spec.id,
        flags: {},
        args: {},
        argv: [],
        cwd: "/workspace/demo",
      }),
    );

    // Then
    expect(result.exitCode).toBe(7);
    expect(harness.events.at(-1)).toMatchObject({ _tag: `cli-${spec.id}-error`, exitCode: 7 });
  });

  test("renders a successful target result through the provided renderer", async () => {
    // Given
    const harness = makeHarness();
    let renderedInput: unknown;
    const spec = {
      ...testSpec(() => Effect.succeed("done")),
      render: (value, input, ctx) => {
        renderedInput = input;
        return `${String(value)}:${ctx?.mode ?? "missing"}`;
      },
    } satisfies LandoCommandSpec;

    // When
    const result = await Effect.runPromise(
      executorFor(entryFor(spec, { flags: { label: Flags.string() } }), harness).run({
        command: spec.id,
        flags: { label: "rendered" },
        args: {},
        argv: [],
        cwd: "/workspace/demo",
      }),
    );

    // Then
    expect(harness.presentation).toEqual(["stdout:done:plain\n"]);
    expect(renderedInput).toMatchObject({ flags: { label: "rendered" } });
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  test("composes a diagnostic report with result tokens and does not rescan it (#3191)", async () => {
    // Given a report line whose path ends in a secret-named key and whose message holds a result token.
    const harness = makeHarness();
    const spec = {
      ...testSpec(() => Effect.succeed("done")),
      redactionTokens: () => ["result-secret"],
      render: () => ({
        _tag: "DiagnosticReport",
        compose: (redact) => `  services.web.environment.API_TOKEN: ${redact("Rejected result-secret.")}`,
      }),
    } satisfies LandoCommandSpec;

    // When
    await Effect.runPromise(
      executorFor(entryFor(spec), harness).run({
        command: spec.id,
        flags: {},
        args: {},
        argv: [],
        cwd: "/workspace/demo",
      }),
    );

    // Then
    expect(harness.presentation).toEqual([
      "stdout:  services.web.environment.API_TOKEN: Rejected [redacted].\n",
    ]);
  });

  test("event-step results apply the same type-side schema redaction and line-stream redaction as direct commands (#3202)", async () => {
    const SecretResultSchema = Schema.Struct({
      password: Schema.String,
      note: Schema.String,
    });
    const value = {
      password: "raw-secret-password",
      note: "value with unterminated 'quote and token=inline-secret",
    };
    const spec = {
      ...testSpec(() => Effect.succeed(value)),
      resultSchema: SecretResultSchema,
      render: (result) => {
        const typed = result as { readonly password: string; readonly note: string };
        return `password=${typed.password}\nnote=${typed.note}`;
      },
    } satisfies LandoCommandSpec;

    const eventHarness = makeHarness();
    await Effect.runPromise(
      executorFor(entryFor(spec), eventHarness).run({
        command: spec.id,
        flags: {},
        args: {},
        argv: [],
        cwd: "/workspace/demo",
      }),
    );

    const directIo = createBufferedRendererIO();
    await runWithRendererHandling(Effect.succeed(value), {
      runtime: Layer.empty,
      rendererMode: "plain",
      resultFormat: "text",
      command: spec.id,
      resultSchema: SecretResultSchema,
      io: directIo,
      hostEnv: {},
      render: (result) => {
        const typed = result as { readonly password: string; readonly note: string };
        return `password=${typed.password}\nnote=${typed.note}`;
      },
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    });

    const eventOutput = eventHarness.presentation.map((entry) => entry.replace(/^stdout:/u, "")).join("");
    expect(eventOutput).not.toContain("raw-secret-password");
    expect(eventOutput).not.toContain("inline-secret");
    expect(eventOutput).toBe(directIo.stdout());
  });

  test("redacts supplied tokens from host shell events and uses the event invocation directory", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "lando-event-shell-cwd-"));
    try {
      const harness = makeHarness();
      const secret = "canonical-host-shell-secret";
      const spec = testSpec(() =>
        ShellRunner.pipe(Effect.flatMap((shell) => shell.exec(`printf '${secret}' > event-marker`))),
      );
      const input = {
        command: spec.id,
        flags: {},
        args: {},
        argv: [],
        cwd,
        redactionTokens: [secret],
      } as const;
      await Effect.runPromise(executorFor(entryFor(spec), harness).run(input));
      expect(await Bun.file(join(cwd, "event-marker")).text()).toBe(secret);
      const shellEvents = harness.events.filter(
        (event) => event._tag === "pre-shell-exec" || event._tag === "post-shell-exec",
      );
      const payload = JSON.stringify(shellEvents);
      expect(shellEvents.map((event) => event._tag)).toEqual(["pre-shell-exec", "post-shell-exec"]);
      expect(payload).not.toContain(secret);
      expect(payload).toContain("[redacted]");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("preserves a tagged target failure", async () => {
    // Given
    const harness = makeHarness();
    const executor = executorFor(
      entryFor(testSpec(() => Effect.fail(new EventCommandTestError({ message: "target failed" })))),
      harness,
    );

    // When
    const exit = await Effect.runPromiseExit(
      executor.run({
        command: "meta:test:event-command",
        flags: {},
        args: {},
        argv: [],
        cwd: "/workspace/demo",
      }),
    );

    // Then
    expect(Exit.isFailure(exit)).toBe(true);
    expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBeInstanceOf(EventCommandTestError);
    expect(harness.events.at(-1)).toMatchObject({
      _tag: "cli-meta:test:event-command-error",
      failureTag: "EventCommandTestError",
    });
  });

  test("preserves a nested command's complete combined cause", async () => {
    // Given: a target whose operation and cleanup both fail.
    const primary = new EventCommandTestError({ message: "target failed" });
    const secondary = new EventCommandTestError({ message: "cleanup failed" });
    const cause = Cause.combine(Cause.fail(primary), Cause.fail(secondary));
    const harness = makeHarness();
    const executor = executorFor(entryFor(testSpec(() => Effect.failCause(cause))), harness);
    // When: the nested target executes.
    const exit = await Effect.runPromiseExit(
      executor.run({
        command: "meta:test:event-command",
        flags: {},
        args: {},
        argv: [],
        cwd: "/workspace/demo",
      }),
    );
    // Then: the parent receives both reasons without squashing.
    expect(
      Exit.isFailure(exit) ? exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error) : [],
    ).toEqual([primary, secondary]);
  });

  test("keeps a nested cleanup defect fatal without displacing the typed primary", async () => {
    // Given: a target whose operation fails and whose cleanup dies.
    const primary = {
      _tag: "EventCommandTestError",
      message: "target failed",
      remediation: "Repair the target.",
    };
    const defect = new Error("cleanup crashed");
    const harness = makeHarness();
    const executor = executorFor(
      entryFor(
        testSpec(() =>
          Effect.fail(primary).pipe(
            Effect.ensuring(Effect.failCause(annotateFailureRole(Cause.die(defect), "cleanup"))),
          ),
        ),
      ),
      harness,
    );
    // When: the nested target executes.
    const exit = await Effect.runPromiseExit(
      executor.run({
        command: "meta:test:event-command",
        flags: {},
        args: {},
        argv: [],
        cwd: "/workspace/demo",
      }),
    );
    if (!Exit.isFailure(exit)) throw new Error("expected nested command failure");
    expect(Cause.hasDies(exit.cause)).toBe(true);
    expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
      kind: "typed",
      source: "elected",
      error: primary,
      additionalErrors: [{ role: "cleanup", error: defect }],
    });
  });

  describe("a crash in a post-start command", () => {
    const crash = new TypeError("nested command crashed");
    const crashingStart = (step: Record<string, unknown> = {}) => {
      const harness = makeHarness();
      const executor = makeEventCommandExecutor(harness.context, [
        entryFor({ ...testSpec(() => Effect.void), id: "meta:test:quiet" }),
        entryFor(testSpec(() => Effect.die(crash))),
      ]);
      const plan = withProjectEvents(
        { ...eventPlan(), root: AbsolutePath.make(tmpdir()) },
        {
          "post-start": [{ lando: "meta:test:quiet" }, { lando: "meta:test:event-command", ...step }],
        },
      );
      return {
        harness,
        start: runPostAppEvent(plan, "post-start").pipe(
          Effect.provideService(EventCommandExecutor, executor),
          Effect.provideService(ProjectApprovals, () => Effect.void),
          Effect.provide(harness.context),
        ),
      };
    };
    const eventStep = "post-start step 2";

    test.each([{}, { ignoreError: true }])("fails the start instead of warning (%j)", async (step) => {
      // Given
      const { harness, start } = crashingStart(step);
      // When
      const exit = await Effect.runPromiseExit(start);
      // Then
      if (!Exit.isFailure(exit)) throw new Error("expected the crash to fail the start");
      expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
        kind: "defect",
        failureContext: { eventStep, eventCommand: "meta:test:event-command" },
      });
      expect(Cause.squash(exit.cause)).toBe(crash);
      expect(harness.events.filter((event) => event._tag === "message.warn")).toEqual([]);
    });

    test.each(["text", "json"] as const)("reports the crash and its step in %s output", async (format) => {
      // Given
      const io = createBufferedRendererIO();
      const exitCodes: number[] = [];
      // When
      await runWithRendererHandling(crashingStart().start, {
        runtime: Layer.empty,
        rendererMode: format === "json" ? "json" : "plain",
        resultFormat: format,
        command: "app:start",
        resultSchema: Schema.Unknown,
        io,
        hostEnv: {},
        setExitCode: (code) => {
          exitCodes.push(code);
        },
        formatError: (failure) =>
          formatBugReport({
            ...failure,
            context: { commandId: "app:start", cacheRoot: "/cache" },
            rendererMode: "plain",
          }),
      });
      // Then
      expect(exitCodes).toEqual([1]);
      if (format === "json") {
        expect(JSON.parse(io.stdout())).toMatchObject({
          ok: false,
          error: {
            _tag: "LandoInternalError",
            context: { eventStep, eventCommand: "meta:test:event-command" },
          },
        });
        return;
      }
      expect(io.stdout()).toBe("");
      expect(io.stderr()).toContain("nested command crashed");
      expect(io.stderr()).toContain(`eventStep: ${eventStep}`);
      expect(io.stderr()).toContain("eventCommand: meta:test:event-command");
    });

    test("reaches a library caller as the crash itself", async () => {
      await expect(Effect.runPromise(invokeOperation(crashingStart().start))).rejects.toBe(crash);
    });
  });

  test("propagates target interruption", async () => {
    // Given
    const harness = makeHarness();
    const executor = executorFor(entryFor(testSpec(() => Effect.interrupt)), harness);

    // When
    const exit = await Effect.runPromiseExit(
      executor.run({
        command: "meta:test:event-command",
        flags: {},
        args: {},
        argv: [],
        cwd: "/workspace/demo",
      }),
    );

    // Then
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(harness.events.at(-1)).toMatchObject({
      _tag: "cli-meta:test:event-command-error",
      failureTag: "Interrupted",
    });
  });

  test("streams app:logs --follow output before propagating interruption", async () => {
    // Given
    const harness = makeHarness();
    const spec = {
      ...testSpec(() =>
        StreamFrameSink.pipe(
          Effect.flatMap((sink) =>
            sink.emit({ kind: "record", _tag: "stdout", service: "app", chunk: "before interrupt" }),
          ),
          Effect.andThen(Effect.interrupt),
        ),
      ),
      id: "app:logs",
      namespace: "app" as const,
      streamingMode: (input: unknown) =>
        typeof input === "object" &&
        input !== null &&
        "flags" in input &&
        typeof input.flags === "object" &&
        input.flags !== null &&
        "follow" in input.flags &&
        input.flags.follow === true
          ? "live"
          : undefined,
    } satisfies LandoCommandSpec;
    const executor = executorFor(entryFor(spec, { flags: { follow: { type: "boolean" } } }), harness);

    // When
    const exit = await Effect.runPromiseExit(
      executor.run({
        command: "app:logs",
        flags: { follow: true },
        args: {},
        argv: [],
        cwd: process.cwd(),
      }),
    );

    // Then
    expect(harness.presentation).toContain("stdout:app stdout: before interrupt\n");
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  });

  test("returns meta:bun nonzero exit without mutating the embedding host exit code", async () => {
    // Given
    const harness = makeHarness(processRunnerFor(() => Effect.succeed({ exitCode: 7 })));
    const priorExitCode = process.exitCode;
    process.exitCode = 91;

    try {
      // When
      const result = await Effect.runPromise(
        executorFor(entryFor(metaBunSpec), harness).run({
          command: "meta:bun",
          flags: {},
          args: {},
          argv: ["--version"],
          cwd: process.cwd(),
          silent: true,
        }),
      );

      // Then
      expect(result.exitCode).toBe(7);
      expect(process.exitCode).toBe(91);
    } finally {
      process.exitCode = priorExitCode ?? 0;
    }
  });

  test("runs meta:x from structured args and returns nonzero without mutating host exit code", async () => {
    // Given
    const requests: ProcessSpawnOptions[] = [];
    const harness = makeHarness(
      processRunnerFor((input) =>
        Effect.sync(() => {
          requests.push(input);
          return { exitCode: 9 };
        }),
      ),
    );
    const priorExitCode = process.exitCode;
    process.exitCode = 92;

    try {
      // When
      const result = await Effect.runPromise(
        executorFor(entryFor(metaXSpec, { args: metaXSpec.args ?? {} }), harness).run({
          command: "meta:x",
          flags: {},
          args: { spec: "example-package" },
          argv: ["--example-flag"],
          cwd: process.cwd(),
          silent: true,
        }),
      );

      // Then
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        cmd: process.execPath,
        args: ["x", "example-package", "--example-flag"],
        capture: true,
      });
      expect(result.exitCode).toBe(9);
      expect(process.exitCode).toBe(92);
    } finally {
      process.exitCode = priorExitCode ?? 0;
    }
  });

  test("provides the resolved cwd through RuntimeCwd without changing process cwd", async () => {
    // Given
    const harness = makeHarness();
    const processCwd = process.cwd();
    const observed: Array<{ readonly runtimeCwd: string; readonly processCwd: string }> = [];
    const executor = executorFor(
      entryFor(
        testSpec(() =>
          RuntimeCwd.pipe(
            Effect.tap((runtimeCwd) =>
              Effect.sync(() => observed.push({ runtimeCwd, processCwd: process.cwd() })),
            ),
          ),
        ),
      ),
      harness,
    );

    // When
    await Effect.runPromise(
      executor.run({
        command: "meta:test:event-command",
        flags: {},
        args: {},
        argv: [],
        cwd: "/workspace/demo",
      }),
    );

    // Then
    expect(observed).toEqual([{ runtimeCwd: "/workspace/demo", processCwd }]);
    expect(process.cwd()).toBe(processCwd);
  });

  test.each([
    [{}, false],
    [{ interactive: true }, true],
  ] as const)(
    "a dispatched command with flags %j sees the host terminal as interactive=%j",
    async (flags, expected) => {
      // Given a host whose own InteractionService has real terminals and would prompt.
      const harness = makeHarness();
      const confirmModes: unknown[] = [];
      const hostInteraction = InteractionService.of({
        id: "host",
        isInteractive: Effect.succeed(true),
        prompt: () => Effect.die("unused"),
        promptAll: () => Effect.die("unused"),
        confirm: (spec) =>
          Effect.sync(() => {
            confirmModes.push(spec.mode);
            return true;
          }),
        select: () => Effect.die("unused"),
        secret: () => Effect.die("unused"),
      });
      const observed: boolean[] = [];
      const spec = testSpec(() =>
        Effect.gen(function* () {
          const interaction = yield* InteractionService;
          observed.push(yield* interaction.isInteractive);
          yield* Effect.scoped(interaction.confirm({ message: "Continue?" }));
        }),
      );
      const executor = makeEventCommandExecutor(
        Context.add(harness.context, InteractionService, hostInteraction),
        [entryFor(spec, { flags: { interactive: Flags.boolean({ description: "Prompt." }) } })],
      );

      // When
      await Effect.runPromise(
        executor.run({ command: "meta:test:event-command", flags, args: {}, argv: [], cwd: process.cwd() }),
      );

      // Then a non-interactive dispatch never reports or uses the host's terminal.
      expect(observed).toEqual([expected]);
      expect(confirmModes).toEqual([expected ? undefined : "non-interactive"]);
    },
  );

  test("runs nested app commands inside the resolved app root", async () => {
    // Given
    const harness = makeHarness();
    const appRoot = await mkdtemp(join(tmpdir(), "lando-event-command-root-"));
    let observedCwd = "";
    const spec = {
      ...testSpec(() =>
        Effect.map(discoveryCwd(), (cwd) => {
          observedCwd = cwd;
          return "done";
        }),
      ),
      namespace: "app" as const,
      id: "app:test:event-command",
    };

    try {
      // When
      await Effect.runPromise(
        executorFor(entryFor(spec), harness).run({
          command: spec.id,
          flags: {},
          args: {},
          argv: [],
          cwd: appRoot,
        }),
      );

      // Then
      expect(observedCwd).toBe(appRoot);
    } finally {
      await rm(appRoot, { recursive: true, force: true });
    }
  });

  test("resolves built-in commands from the complete canonical registry", async () => {
    // Given
    const harness = makeHarness();
    const { builtInCommandEntries } = await import("../../src/cli/built-in-command-registry.ts");
    expect(builtInCommandEntries.length).toBeGreaterThan(0);
    const executor = makeEventCommandExecutor(harness.context, builtInCommandEntries);

    // When
    const result = await Effect.runPromise(
      executor.run({ command: "meta:version", flags: {}, args: {}, argv: [], cwd: process.cwd() }),
    );

    // Then
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    // A result can hold secrets, so only a caller that asks for it gets it.
    const asked = await Effect.runPromise(
      executor.run({
        command: "meta:version",
        flags: {},
        args: {},
        argv: [],
        cwd: process.cwd(),
        returnValue: true,
      }),
    );
    expect(asked.value).toMatchObject({ core: expect.any(String) });
  });

  test("runs an app command reentrantly beneath an outer non-current resolved cwd", async () => {
    // Given
    const harness = makeHarness();
    const appRoot = await mkdtemp(join(tmpdir(), "lando-event-command-reentrant-root-"));
    let observedCwd = "";
    const spec = {
      ...testSpec(() =>
        Effect.map(discoveryCwd(), (cwd) => {
          observedCwd = cwd;
        }),
      ),
      namespace: "app" as const,
      id: "app:test:event-command",
    };

    try {
      // When
      const result = await Effect.runPromise(
        withResolvedCwd(
          appRoot,
          executorFor(entryFor(spec), harness).run({
            command: spec.id,
            flags: {},
            args: {},
            argv: [],
            cwd: appRoot,
          }),
        ).pipe(Effect.timeout("250 millis")),
      );

      // Then
      expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
      expect(observedCwd).toBe(appRoot);
    } finally {
      await rm(appRoot, { recursive: true, force: true });
    }
  });

  test("silent suppresses target renderer presentation but preserves lifecycle events", async () => {
    // Given
    const harness = makeHarness();
    const spec = {
      ...testSpec(() =>
        Renderer.pipe(
          Effect.flatMap((renderer) =>
            Effect.all([renderer.message.info("hidden message"), renderer.output.stdout("hidden output")]),
          ),
        ),
      ),
      render: () => "hidden rendered result",
    } satisfies LandoCommandSpec;

    // When
    await Effect.runPromise(
      executorFor(entryFor(spec), harness).run({
        command: spec.id,
        flags: {},
        args: {},
        argv: [],
        cwd: "/workspace/demo",
        silent: true,
      }),
    );

    // Then
    expect(harness.presentation).toEqual([]);
    expect(harness.events.map((event) => event._tag)).toEqual([`cli-${spec.id}-init`, `cli-${spec.id}-run`]);
  });

  test("preserves metadata flag validation", async () => {
    // Given
    const harness = makeHarness();
    const executor = executorFor(
      entryFor(
        testSpec(() => Effect.void),
        {
          flags: { allowed: Flags.boolean() },
          args: { value: Args.string() },
        },
      ),
      harness,
    );

    // When
    const unknownFlag = await Effect.runPromiseExit(
      executor.run({
        command: "meta:test:event-command",
        flags: { bogus: true },
        args: {},
        argv: [],
        cwd: process.cwd(),
      }),
    );
    // Then
    expect(Exit.isFailure(unknownFlag)).toBe(true);
  });

  test("validates required arguments, flag values, and strict raw input", async () => {
    // Given
    const harness = makeHarness();
    const executor = executorFor(
      entryFor(
        testSpec(() => Effect.void),
        {
          flags: {
            count: Flags.integer({ required: true }),
            enabled: Flags.boolean(),
            mode: Flags.string({ options: ["safe", "fast"] }),
          },
          args: { target: Args.string({ required: true }) },
        },
      ),
      harness,
    );

    // When
    const cases = [
      { flags: { count: 1, mode: "safe" }, args: {}, argv: [] },
      { flags: { count: "many", mode: "safe" }, args: { target: "app" }, argv: [] },
      { flags: { count: 1, enabled: "yes", mode: "safe" }, args: { target: "app" }, argv: [] },
      { flags: { count: 1, mode: "unsafe" }, args: { target: "app" }, argv: [] },
      { flags: { count: 1, mode: "safe" }, args: { target: "app" }, argv: ["extra"] },
    ];
    const exits = await Promise.all(
      cases.map((input) =>
        Effect.runPromiseExit(
          executor.run({ command: "meta:test:event-command", ...input, cwd: process.cwd() }),
        ),
      ),
    );

    // Then
    expect(exits.every(Exit.isFailure)).toBe(true);
    expect(
      exits.map((exit) => (Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "success")),
    ).toEqual([
      expect.stringContaining("Missing required argument target"),
      expect.stringContaining("flag count"),
      expect.stringContaining("flag enabled"),
      expect.stringContaining("does not accept that mode"),
      expect.stringContaining("does not accept raw arguments"),
    ]);
  });

  test("discovers and executes a plugin command loader from the production graph", async () => {
    // Given
    const harness = makeHarness();
    let ran = false;
    const manifest = Schema.decodeSync((await import("@lando/sdk/schema")).PluginManifest)({
      name: "@example/commands",
      version: "1.0.0",
      api: 4,
      contributes: { commands: [{ id: "meta:example:hello", summary: "Hello from a plugin." }] },
    });
    const module = {
      name: manifest.name,
      manifest,
      commands: new Map([
        [
          "meta:example:hello",
          async () => ({
            id: "meta:example:hello",
            summary: "Hello from a plugin.",
            namespace: "meta" as const,
            bootstrap: "plugins" as const,
            resultSchema: Schema.Unknown,
            run: () =>
              Effect.sync(() => {
                ran = true;
              }),
          }),
        ],
      ]),
    };
    const context = Context.add(harness.context, PluginContributionGraph, {
      plugins: [{ source: "explicit", manifest, entry: module, module }],
      globalPlugins: [{ source: "explicit", manifest, entry: module, module }],
      certificateAuthorities: [],
      commands: [
        {
          id: "meta:example:hello",
          pluginName: String(manifest.name),
          descriptor: { id: "meta:example:hello", summary: "Hello from a plugin." },
          source: "explicit",
          load:
            module.commands.get("meta:example:hello") ??
            (() => Promise.reject(new TypeError("missing loader"))),
        },
      ],
      hostContext: Context.empty(),
    });

    // When
    await Effect.runPromise(
      makeEventCommandExecutor(context).run({
        command: "meta:example:hello",
        flags: {},
        args: {},
        argv: [],
        cwd: process.cwd(),
      }),
    );

    // Then
    expect(ran).toBe(true);
    expect(harness.events.map((event) => event._tag)).toEqual([
      "cli-meta:example:hello-init",
      "cli-meta:example:hello-run",
    ]);
  });

  test("streams a live plugin command's output during an event step", async () => {
    // Given: a plugin command that declares live output and emits through the sink.
    const harness = makeHarness();
    let sawSink = false;
    const spec: ExecutableCommandSpec = {
      id: "meta:example:stream",
      summary: "Stream from a plugin.",
      namespace: "meta",
      bootstrap: "plugins",
      streamingMode: "live",
      resultSchema: Schema.Unknown,
      run: () =>
        Effect.gen(function* () {
          const sink = yield* Effect.serviceOption(StreamFrameSink);
          sawSink = sink._tag === "Some";
          if (sink._tag === "Some")
            yield* sink.value.emit({ _tag: "stderr", kind: "bytes", chunk: "working\n" });
        }),
    };
    const context = Context.add(harness.context, PluginContributionGraph, {
      plugins: [],
      globalPlugins: [],
      certificateAuthorities: [],
      commands: [
        {
          id: spec.id,
          pluginName: "@example/streams",
          descriptor: { id: spec.id, summary: "Stream from a plugin." },
          source: "explicit",
          load: async () => spec,
        },
      ],
      hostContext: Context.empty(),
    });

    // When
    await Effect.runPromise(
      makeEventCommandExecutor(context).run({
        command: spec.id,
        flags: {},
        args: {},
        argv: [],
        cwd: process.cwd(),
      }),
    );

    // Then: the step got the live sink and its output reached the renderer.
    expect(sawSink).toBe(true);
    expect(harness.presentation).toContain("stderr:working\n");
  });

  test("executes an effective tooling canonical id and redacts host secrets in returned output", async () => {
    // Given
    const harness = makeHarness();
    const plan = attachEffectiveTooling(
      { ...eventPlan(), root: AbsolutePath.make(process.cwd()) },
      { lint: { cmd: "bun run lint" } },
    );
    const invocations: string[] = [];
    const hostSecret = "event-executor-host-canary";
    const context = harness.context.pipe(
      Context.add(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("test")]),
        }),
      ),
      Context.add(ToolingEngine, {
        id: "test",
        run: (invocation) =>
          Effect.sync(() => {
            invocations.push(invocation.tool);
            return {
              tool: invocation.tool,
              service: ":lando",
              exitCode: 0,
              stdout: `tooling stdout ${hostSecret}`,
              stderr: `tooling stderr ${hostSecret}`,
            };
          }),
      }),
    );
    const input = {
      command: "app:lint",
      flags: {},
      args: {},
      argv: [],
      cwd: process.cwd(),
      plan,
    };

    // When
    const result = await withEnvVar("LANDO_TEST_EXECUTOR_PASSWORD", hostSecret, () =>
      Effect.runPromise(makeEventCommandExecutor(context).run(input)),
    );

    // Then
    expect(invocations).toEqual(["lint"]);
    expect(result).toEqual({
      exitCode: 0,
      stdout: "tooling stdout [redacted]",
      stderr: "tooling stderr [redacted]",
    });
    expect(harness.presentation).toEqual([]);
  });

  test("accepts declared tooling flags when the task disables positional arguments", async () => {
    // Given
    const harness = makeHarness();
    const plan = attachEffectiveTooling(
      { ...eventPlan(), root: AbsolutePath.make(process.cwd()) },
      {
        inspect: {
          cmd: "inspect",
          arguments: false,
          flags: { verbose: { boolean: true } },
        },
      },
    );
    const invocations: ToolingInvocation[] = [];
    const context = harness.context.pipe(
      Context.add(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("test")]),
        }),
      ),
      Context.add(ToolingEngine, {
        id: "test",
        run: (invocation) =>
          Effect.sync(() => {
            invocations.push(invocation);
            return { tool: "inspect", service: ":lando", exitCode: 0, stdout: "", stderr: "" };
          }),
      }),
    );

    // When
    const result = await Effect.runPromise(
      makeEventCommandExecutor(context).run({
        command: "app:inspect",
        flags: { verbose: true },
        args: {},
        argv: [],
        cwd: process.cwd(),
        plan,
      }),
    );

    // Then
    expect(result).toMatchObject({ exitCode: 0 });
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toMatchObject({
      commands: [["sh", "-c", 'inspect "$@"', "lando-tooling", "--verbose"]],
    });
    expect(invocations[0]?.tty).toBeUndefined();
    expect(invocations[0]?.hostTerminal).toBeUndefined();
  });

  test("redacts flag-shaped raw argv from nested lifecycle events without changing target argv", async () => {
    // Given
    const harness = makeHarness();
    const secret = "--RAW-ARGV-SECRET";
    const invocations: ToolingInvocation[] = [];
    const plan = attachEffectiveTooling(
      withProjectEvents(
        { ...eventPlan(), root: AbsolutePath.make(process.cwd()) },
        { "pre-start": [{ lando: "app:inspect", raw: [secret] }] },
      ),
      { inspect: { cmd: "inspect" } },
    );
    const context = harness.context.pipe(
      Context.add(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("test")]),
        }),
      ),
      Context.add(ToolingEngine, {
        id: "test",
        run: (invocation) =>
          Effect.sync(() => {
            invocations.push(invocation);
            return { tool: invocation.tool, service: ":lando", exitCode: 0, stdout: "", stderr: "" };
          }),
      }),
    );
    const executor = makeEventCommandExecutor(context);
    const runtime = Context.add(context, EventCommandExecutor, executor);

    // When
    await Effect.runPromise(runAppEvent(plan, "pre-start").pipe(Effect.provide(runtime)));

    // Then
    expect(invocations[0]?.commands[0]).toContain(secret);
    const lifecycle = harness.events.filter(
      (event) => event._tag === "cli-app:inspect-init" || event._tag === "cli-app:inspect-run",
    );
    expect(lifecycle).toHaveLength(2);
    const payload = JSON.stringify(lifecycle);
    expect(payload).not.toContain(secret);
    expect(lifecycle).toMatchObject([
      { argv: [], args: {}, flags: {} },
      { argv: [], args: {}, flags: {} },
    ]);
    expect(harness.presentation).toEqual([]);
  });

  test("omits canonical tooling details and redacts nonzero failure output", async () => {
    // Given
    const harness = makeHarness();
    const secret = "TOOLING-ENV-SECRET";
    const plan = attachEffectiveTooling(
      withProjectEvents(
        { ...eventPlan(), root: AbsolutePath.make(process.cwd()) },
        { "pre-start": [{ lando: "app:inspect" }] },
      ),
      { inspect: { cmd: "inspect", env: { API_TOKEN: secret } } },
    );
    const context = harness.context.pipe(
      Context.add(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("test")]),
        }),
      ),
      Context.add(ToolingEngine, {
        id: "test",
        run: (invocation) => {
          const token = invocation.env?.API_TOKEN ?? "missing";
          return Effect.succeed({
            tool: invocation.tool,
            service: ":lando",
            exitCode: 7,
            stdout: `stdout:${token}`,
            stderr: `stderr:${token}`,
          });
        },
      }),
    );
    const executor = makeEventCommandExecutor(context);
    const runtime = Context.add(context, EventCommandExecutor, executor);

    // When
    const error = await Effect.runPromise(
      Effect.flip(runAppEvent(plan, "pre-start").pipe(Effect.provide(runtime))),
    );

    // Then
    expect(error).toMatchObject({ _tag: "LandofileEventStepFailedError", exitCode: 7 });
    if (error._tag !== "LandofileEventStepFailedError") throw error;
    expect(error.outputTail).toBe("stdout:[redacted]\nstderr:[redacted]");
    const details = harness.events.filter((event) => event._tag === "task.detail");
    expect(details).toEqual([]);
    const payload = JSON.stringify(details);
    expect(payload).not.toContain(secret);
    expect(JSON.stringify(error)).toContain("[redacted]");
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(harness.presentation).toEqual([]);
  });

  test("rejects an unknown built-in canonical id with a tagged lookup error naming close matches", async () => {
    // Given
    const harness = makeHarness();
    const executor = executorFor(entryFor(testSpec(() => Effect.void)), harness);

    // When
    const missing = await Effect.runPromiseExit(
      executor.run({
        command: "meta:test:event-commnd",
        flags: {},
        args: {},
        argv: [],
        cwd: process.cwd(),
      }),
    );

    // Then
    expect(Exit.isFailure(missing)).toBe(true);
    expect(Exit.isFailure(missing) ? Cause.squash(missing.cause) : undefined).toMatchObject({
      _tag: "ToolingCommandLookupError",
      target: "meta:test:event-commnd",
      targetKind: "built-in",
      remediation: expect.stringContaining("meta:test:event-command"),
    });
  });

  test("reports an unknown tooling canonical id against the effective tooling registry", async () => {
    // Given
    const harness = makeHarness();
    const plan = attachEffectiveTooling(
      { ...eventPlan(), root: AbsolutePath.make(process.cwd()) },
      { lint: { cmd: "bun run lint" } },
    );

    // When
    const missing = await Effect.runPromiseExit(
      makeEventCommandExecutor(harness.context, []).run({
        command: "app:lnt",
        flags: {},
        args: {},
        argv: [],
        cwd: process.cwd(),
        plan,
      }),
    );

    // Then
    expect(Exit.isFailure(missing)).toBe(true);
    expect(Exit.isFailure(missing) ? Cause.squash(missing.cause) : undefined).toMatchObject({
      _tag: "ToolingCommandLookupError",
      target: "app:lnt",
      targetKind: "tooling",
      remediation: expect.stringContaining("app:lint"),
    });
  });

  test("rejects a bare tooling name because command steps accept canonical ids only", async () => {
    // Given
    const harness = makeHarness();
    const plan = attachEffectiveTooling(
      { ...eventPlan(), root: AbsolutePath.make(process.cwd()) },
      { lint: { cmd: "bun run lint" } },
    );

    // When
    const bare = await Effect.runPromiseExit(
      makeEventCommandExecutor(harness.context, []).run({
        command: "lint",
        flags: {},
        args: {},
        argv: [],
        cwd: process.cwd(),
        plan,
      }),
    );

    // Then
    expect(Exit.isFailure(bare)).toBe(true);
    expect(Exit.isFailure(bare) ? Cause.squash(bare.cause) : undefined).toMatchObject({
      _tag: "ToolingCommandLookupError",
      target: "lint",
    });
  });

  test("rejects an unknown named canonical command argument", async () => {
    // Given
    const harness = makeHarness();
    const executor = executorFor(
      entryFor(
        testSpec(() => Effect.void),
        { args: { value: Args.string() } },
      ),
      harness,
    );

    // When
    const unknownArg = await Effect.runPromiseExit(
      executor.run({
        command: "meta:test:event-command",
        flags: {},
        args: { bogus: "value" },
        argv: [],
        cwd: process.cwd(),
      }),
    );

    // Then
    expect(Exit.isFailure(unknownArg)).toBe(true);
    expect(Exit.isFailure(unknownArg) ? Cause.squash(unknownArg.cause) : undefined).toMatchObject({
      _tag: "CommandInputValidationError",
      target: "meta:test:event-command",
      field: "bogus",
      kind: "arg",
      reason: "unknown",
    });
  });

  test.each([
    { value: "remtoe", suggestion: 'Did you mean "remote"? ' },
    { value: "unrelated", suggestion: "" },
  ])(
    "rejects a repeatable positional choice $value before running its command",
    async ({ value, suggestion }) => {
      const harness = makeHarness();
      let ran = false;
      const executor = executorFor(
        entryFor(
          testSpec(() =>
            Effect.sync(() => {
              ran = true;
            }),
          ),
          {
            args: { destination: Args.string({ options: ["local", "remote"], multiple: true }) },
          },
        ),
        harness,
      );
      const error = await Effect.runPromise(
        Effect.flip(
          executor.run({
            command: "meta:test:event-command",
            flags: {},
            args: { destination: ["local", value] },
            argv: [],
            cwd: process.cwd(),
          }),
        ),
      );
      expect(error).toMatchObject({
        _tag: "CommandInputValidationError",
        target: "meta:test:event-command",
        field: "destination",
        kind: "arg",
        reason: "option",
        remediation: `${suggestion}destination takes one of: local, remote.`,
      });
      expect(ran).toBe(false);
    },
  );

  test("rejects deferred canonical commands with the structured not-implemented error", async () => {
    // Given
    const harness = makeHarness();
    const unavailable = {
      summary: "Deferred test command.",
      remediation: "Use an implemented command.",
    };
    const spec: LandoCommandSpec = {
      ...testSpec(() => Effect.die("deferred command must not run")),
      unavailable,
    };
    const entry: BuiltInCommandEntry = entryFor(spec);

    // When
    const executor = executorFor(entry, harness);
    const input = {
      command: spec.id,
      flags: {},
      args: {},
      argv: [],
      cwd: process.cwd(),
    };
    const validationError = await Effect.runPromise(Effect.flip(executor.validate?.(input) ?? Effect.void));
    const runError = await Effect.runPromise(Effect.flip(executor.run(input)));

    // Then
    expect(validationError).toMatchObject({ _tag: "NotImplementedError", commandId: spec.id });
    expect(runError).toMatchObject({ _tag: "NotImplementedError", commandId: spec.id });
  });

  test("rejects embedding-exempt canonical commands with actionable structured remediation", async () => {
    // Given
    const harness = makeHarness();
    const spec: LandoCommandSpec = {
      ...testSpec(() => Effect.die("embedding-exempt command must not run")),
      embeddingExempt: {
        reason: "This command requires native process ownership.",
        remediation: "Run it through the native Lando CLI.",
      },
    };
    const entry = entryFor(spec);
    const executor = makeEventCommandExecutor(harness.context, [entry]);
    const input = {
      command: spec.id,
      flags: {},
      args: {},
      argv: [],
      cwd: process.cwd(),
    };

    // When
    const validationError = await Effect.runPromise(Effect.flip(executor.validate?.(input) ?? Effect.void));
    const runError = await Effect.runPromise(Effect.flip(executor.run(input)));

    // Then
    expect(validationError).toMatchObject({
      _tag: "NotImplementedError",
      commandId: spec.id,
      remediation: "Run it through the native Lando CLI.",
    });
    expect(runError).toMatchObject({
      _tag: "NotImplementedError",
      commandId: spec.id,
      remediation: "Run it through the native Lando CLI.",
    });
  });

  test("keeps canonical arguments structured and exposes raw argv as parsedArgv", async () => {
    // Given
    const harness = makeHarness();
    let captured:
      | { readonly parsedArgv: ReadonlyArray<string>; readonly args: Record<string, unknown> }
      | undefined;
    const spec = {
      ...testSpec((input) =>
        Effect.sync(() => {
          if (typeof input === "object" && input !== null && "argv" in input && "args" in input) {
            captured = {
              parsedArgv: extractSpecParsedArgv(input),
              args:
                typeof input.args === "object" && input.args !== null
                  ? Object.fromEntries(Object.entries(input.args))
                  : {},
            };
          }
          return "done";
        }),
      ),
      strict: false,
    } satisfies LandoCommandSpec;
    const executor = executorFor(entryFor(spec, { args: { target: Args.string() } }), harness);

    // When
    await Effect.runPromise(
      executor.run({
        command: "meta:test:event-command",
        flags: {},
        args: { target: "named" },
        argv: ["--", "raw", "tail"],
        cwd: "/workspace/demo",
      }),
    );

    // Then
    expect(captured).toEqual({ args: { target: "named" }, parsedArgv: ["named", "--", "raw", "tail"] });
  });

  test("parses every occurrence of a multiple canonical flag in order", async () => {
    // Given
    const harness = makeHarness();
    let captured: unknown;
    const spec = testSpec((input) =>
      Effect.sync(() => {
        captured = input;
      }),
    );
    const executor = executorFor(
      entryFor(spec, {
        flags: {
          label: Flags.string({
            multiple: true,
            parse: async (value) => value.toUpperCase(),
          }),
        },
      }),
      harness,
    );

    // When
    await Effect.runPromise(
      executor.run({
        command: spec.id,
        flags: { label: ["first", "second"] },
        args: {},
        argv: [],
        cwd: process.cwd(),
      }),
    );

    // Then
    expect(captured).toMatchObject({ flags: { label: ["FIRST", "SECOND"] } });
  });

  test("normalizes all primitive command input kinds and preserves declaration order", async () => {
    // Given
    const spec = {
      id: "meta:test:parser",
      summary: "Parser fixture.",
      namespace: "meta",
      bootstrap: "none",
      strict: false,
      flags: {
        decimal: { type: "number" },
        integer: { type: "option", valueType: "integer" },
        enabled: { type: "boolean" },
        mode: { type: "option", options: ["SAFE", "FAST"], parse: (value) => value.toUpperCase() },
        labels: { type: "option", multiple: true, parse: async (value) => `[${value}]` },
      },
      args: {
        target: { type: "option" },
        paths: { type: "option", multiple: true },
      },
      resultSchema: Schema.Unknown,
      run: () => Effect.void,
    } satisfies ExecutableCommandSpec;

    // When
    const input = await Effect.runPromise(
      validateEventCommandInput(spec, {
        flags: { labels: ["one", "two"], mode: "safe", enabled: false, integer: 4, decimal: 1.25 },
        args: { paths: ["a", "b"], target: "app" },
        raw: ["--", "tail"],
      }),
    );

    // Then
    expect(input).toEqual({
      argv: ["--", "tail"],
      parsedArgv: ["app", "a", "b", "--", "tail"],
      interaction: "non-interactive",
      flags: { decimal: 1.25, integer: 4, enabled: false, mode: "SAFE", labels: ["[one]", "[two]"] },
      args: { target: "app", paths: ["a", "b"] },
    });
    expect(Object.keys(input.flags)).toEqual(["decimal", "integer", "enabled", "mode", "labels"]);
    expect(Object.keys(input.args)).toEqual(["target", "paths"]);
    expect(Object.getPrototypeOf(input.flags)).toBeNull();
    expect(Object.getPrototypeOf(input.args)).toBeNull();
  });

  test("uses defaults only when a command input field is absent", async () => {
    // Given
    const spec = {
      id: "meta:test:defaults",
      summary: "Default fixture.",
      namespace: "meta",
      bootstrap: "none",
      flags: {
        enabled: { type: "boolean", default: false },
        retries: { type: "option", valueType: "integer", default: 0 },
        label: { type: "option", default: "" },
      },
      resultSchema: Schema.Unknown,
      run: () => Effect.void,
    } satisfies ExecutableCommandSpec;

    // When
    const input = await Effect.runPromise(validateEventCommandInput(spec, { flags: {}, args: {}, raw: [] }));

    // Then
    expect(input.flags).toEqual({ enabled: false, retries: 0, label: "" });
  });

  test("rejects an explicitly undefined field instead of replacing it with its default", async () => {
    // Given
    const spec = {
      id: "meta:test:defaults",
      summary: "Default fixture.",
      namespace: "meta",
      bootstrap: "none",
      flags: { enabled: { type: "boolean", default: true } },
      resultSchema: Schema.Unknown,
      run: () => Effect.void,
    } satisfies ExecutableCommandSpec;

    // When
    const error = await Effect.runPromise(
      Effect.flip(validateEventCommandInput(spec, { flags: { enabled: undefined }, args: {}, raw: [] })),
    );

    // Then
    expect(error).toMatchObject({
      _tag: "CommandInputValidationError",
      target: spec.id,
      field: "enabled",
      kind: "flag",
      reason: "type",
    });
  });

  test("rejects non-finite, fractional integer, loose boolean, cardinality, option, and parser failures", async () => {
    // Given
    const rejectingParser = new EventCommandTestError({ message: "parser rejected value" });
    const spec = {
      id: "meta:test:invalid-input",
      summary: "Invalid input fixture.",
      namespace: "meta",
      bootstrap: "none",
      flags: {
        decimal: { type: "number" },
        integer: { type: "option", valueType: "integer" },
        enabled: { type: "boolean" },
        mode: { type: "option", options: ["safe"] },
        single: { type: "option" },
        multiple: { type: "option", multiple: true },
        parsed: {
          type: "option",
          parse: async () => Promise.reject(rejectingParser),
        },
      },
      resultSchema: Schema.Unknown,
      run: () => Effect.void,
    } satisfies ExecutableCommandSpec;
    const cases = [
      { field: "decimal", value: Number.NaN, reason: "type" },
      { field: "decimal", value: Number.POSITIVE_INFINITY, reason: "type" },
      { field: "integer", value: 1.5, reason: "type" },
      { field: "enabled", value: "true", reason: "type" },
      { field: "mode", value: "fast", reason: "option" },
      { field: "single", value: ["one"], reason: "type" },
      { field: "multiple", value: "one", reason: "type" },
      { field: "parsed", value: "bad", reason: "parse" },
    ] as const;

    // When
    const errors = await Promise.all(
      cases.map(({ field, value }) =>
        Effect.runPromise(
          Effect.flip(validateEventCommandInput(spec, { flags: { [field]: value }, args: {}, raw: [] })),
        ),
      ),
    );

    // Then
    expect(errors.map(({ field, reason, cause }) => ({ field, reason, cause }))).toEqual(
      cases.map(({ field, reason }) => ({
        field,
        reason,
        ...(field === "parsed" ? { cause: rejectingParser } : { cause: undefined }),
      })),
    );
  });

  test("rejects own keys that exist only on Object.prototype", async () => {
    // Given
    const spec = {
      id: "meta:test:prototype",
      summary: "Prototype fixture.",
      namespace: "meta",
      bootstrap: "none",
      flags: {},
      resultSchema: Schema.Unknown,
      run: () => Effect.void,
    } satisfies ExecutableCommandSpec;
    const flags = Object.assign(Object.create(null), { toString: "owned" });

    // When
    const error = await Effect.runPromise(
      Effect.flip(validateEventCommandInput(spec, { flags, args: {}, raw: [] })),
    );

    // Then
    expect(error).toMatchObject({ field: "toString", kind: "flag", reason: "unknown" });
  });

  test("ignores inherited input keys", async () => {
    // Given
    const spec = {
      id: "meta:test:prototype",
      summary: "Prototype fixture.",
      namespace: "meta",
      bootstrap: "none",
      flags: { label: { type: "option", required: true } },
      resultSchema: Schema.Unknown,
      run: () => Effect.void,
    } satisfies ExecutableCommandSpec;
    const flags = Object.create({ inherited: "ignored" });
    Object.defineProperty(flags, "label", { value: "owned", enumerable: true });

    // When
    const input = await Effect.runPromise(validateEventCommandInput(spec, { flags, args: {}, raw: [] }));

    // Then
    expect(input.flags).toEqual({ label: "owned" });
    expect(Object.hasOwn(input.flags, "inherited")).toBe(false);
  });
});

const yieldInvocation = (commandId: string, cwd: string) =>
  Effect.runSync(
    makeNestedCommandInvocation(commandId, {
      argv: [commandId],
      args: {},
      flags: {},
      cwd,
    }),
  );

test("an event step validates a recipe in its step directory, never with the parent app's plugins", async () => {
  // Given a step directory holding an app whose local plugin records any import, and a parent
  // runtime without a plugin registry, so the step cannot borrow one
  const root = await mkdtemp(join(tmpdir(), "event-recipe-validate-"));
  try {
    const app = join(root, "app");
    const plugin = join(app, ".lando", "plugins", "local-plugin");
    const marker = join(root, "imported");
    const manifest = { name: "@example/local-plugin", version: "1.0.0", api: 4, entry: "index.ts" };
    await Bun.write(join(app, ".lando.yml"), "name: incumbent\n");
    await Bun.write(join(plugin, "package.json"), JSON.stringify({ landoPlugin: manifest }));
    await Bun.write(
      join(plugin, "index.ts"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "imported");\nexport default {};\n`,
    );
    await Bun.write(
      join(app, ".lando", "plugins", "registry.json"),
      JSON.stringify({ [manifest.name]: { name: manifest.name, version: manifest.version, path: plugin } }),
    );
    await Bun.write(
      join(root, "small", "recipe.yml"),
      "id: small\ntitle: Small\ndescription: Fixture\nversion: 1.0.0\nconfig:\n  services:\n    web:\n      type: lando\n      image: busybox:1.37\n      command: sleep infinity\n",
    );
    const harness = makeHarness();
    const paths = makeLandoPaths({
      userDataRoot: join(root, "data"),
      userCacheRoot: join(root, "cache"),
      userConfRoot: join(root, "conf"),
    });
    const executor = makeEventCommandExecutor(harness.context.pipe(Context.add(PathsService, paths)), [
      builtInEntryForSpec(metaRecipesValidateSpec),
    ]);

    // When the step validates the recipe
    const result = await Effect.runPromise(
      executor.run({
        command: "meta:recipes:validate",
        flags: {},
        args: { path: join(root, "small") },
        argv: [],
        cwd: app,
      }),
    );

    // Then the step directory's Landofile is the destination and the app's plugin never loaded
    const presented = harness.presentation.join("\n");
    expect(result.exitCode).toBe(0);
    expect(presented).toContain("readiness: conflict");
    expect(presented).toContain(join(app, ".lando.yml"));
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("an event step inside an app generation validates with the host's plugins, not the app's", async () => {
  // Given an app generation's context: a manifest resolution and plugin graph that select an
  // app-local plugin contributing the service type the recipe uses
  const root = await mkdtemp(join(tmpdir(), "event-recipe-generation-"));
  try {
    const app = join(root, "app");
    const plugin = join(app, ".lando", "plugins", "local-plugin");
    const marker = join(root, "imported");
    const manifest = {
      name: "@example/local-plugin",
      version: "1.0.0",
      api: 4,
      entry: "index.ts",
      contributes: { serviceTypes: ["app-thing"] },
    };
    await Bun.write(join(app, ".lando.yml"), "name: incumbent\n");
    await Bun.write(join(plugin, "package.json"), JSON.stringify({ landoPlugin: manifest }));
    await Bun.write(
      join(plugin, "index.ts"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "imported");\nexport default {};\n`,
    );
    await Bun.write(
      join(app, ".lando", "plugins", "registry.json"),
      JSON.stringify({ [manifest.name]: { name: manifest.name, version: manifest.version, path: plugin } }),
    );
    await Bun.write(
      join(root, "small", "recipe.yml"),
      "id: small\ntitle: Small\ndescription: Fixture\nversion: 1.0.0\nconfig:\n  services:\n    web:\n      type: app-thing\n",
    );
    const paths = makeLandoPaths({
      userDataRoot: join(root, "data"),
      userCacheRoot: join(root, "cache"),
      userConfRoot: join(root, "conf"),
    });
    await approveProjectPlugins(app, paths);
    const resolution = await Effect.runPromise(
      resolvePluginManifests({ bundled: [], directories: [], cwd: app }).pipe(
        Effect.provide(projectPluginServices(paths)),
      ),
    );
    expect(resolution.plugins.map(({ manifest }) => String(manifest.name))).toContain(manifest.name);
    const host = await Effect.runPromise(hostPlugins);
    const appPlugin = {
      source: "app" as const,
      manifest: Schema.decodeUnknownSync(PluginManifest)(manifest),
    };
    const graph = PluginContributionGraph.of({
      plugins: [...host.plugins, appPlugin],
      globalPlugins: host.plugins,
      certificateAuthorities: host.certificateAuthorities,
      commands: [],
      hostContext: Context.empty(),
    });
    const harness = makeHarness();
    const context = harness.context.pipe(
      Context.add(PathsService, paths),
      Context.add(PluginManifestResolution, resolution),
      Context.add(PluginContributionGraph, graph),
    );
    const executor = makeEventCommandExecutor(context, [builtInEntryForSpec(metaRecipesValidateSpec)]);

    // When an event step validates the recipe from the app directory
    const result = await Effect.runPromise(
      executor.run({
        command: "meta:recipes:validate",
        flags: {},
        args: { path: join(root, "small") },
        argv: [],
        cwd: app,
      }),
    );

    // Then the app's service type is unknown to the lint and its plugin never loaded
    const presented = harness.presentation.join("\n");
    expect(result.exitCode).toBe(1);
    expect(presented).toContain("services.web.type");
    expect(presented).toContain("app-thing");
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("an app that shadows a user plugin's certificate authority does not change an event step's verdict", async () => {
  // Given a user plugin that contributes a default certificate authority, an app plugin of the same
  // name that contributes none, and a recipe whose service asks for certificates
  const root = await mkdtemp(join(tmpdir(), "event-recipe-ca-"));
  try {
    const data = join(root, "data");
    const app = join(root, "app");
    const plugin = async (directory: string, contributes: object) => {
      const manifest = { name: "@example/ca", version: "1.0.0", api: 4, entry: "index.ts", contributes };
      await Bun.write(join(directory, "ca", "package.json"), JSON.stringify({ landoPlugin: manifest }));
      await Bun.write(join(directory, "ca", "index.ts"), "export default {};\n");
      await Bun.write(
        join(directory, "registry.json"),
        JSON.stringify({
          [manifest.name]: { name: manifest.name, version: "1.0.0", path: join(directory, "ca") },
        }),
      );
    };
    await plugin(join(data, "plugins"), {
      certificateAuthorities: [
        { id: "example-ca", module: "./ca.ts", defaultFor: { platform: ["darwin", "linux", "win32"] } },
      ],
    });
    await plugin(join(app, ".lando", "plugins"), {});
    await Bun.write(join(app, ".lando.yml"), "name: incumbent\n");
    await Bun.write(
      join(root, "tls", "recipe.yml"),
      "id: tls\ntitle: TLS\ndescription: Fixture\nversion: 1.0.0\nconfig:\n  services:\n    web:\n      type: lando\n      image: busybox:1.37\n      tls:\n        cert: true\n",
    );
    const paths = makeLandoPaths({
      userDataRoot: data,
      userCacheRoot: join(root, "cache"),
      userConfRoot: join(root, "conf"),
    });
    await approveProjectPlugins(app, paths);
    const graph = await Effect.runPromise(
      Effect.scoped(
        Layer.build(
          PluginContributionGraph.layer<never>(
            {
              layers: [],
              manifests: [],
              discovery: { bundled: true, system: false, user: true, app: true, disable: [] },
              externalImports: true,
              cwd: app,
            },
            bundledPluginModules(),
          ),
        ),
      ).pipe(
        Effect.map((context) => Context.get(context, PluginContributionGraph)),
        Effect.provide(projectPluginServices(paths)),
      ),
    );
    expect(graph.plugins.find(({ manifest }) => manifest.name === "@example/ca")?.source).toBe("app");
    const harness = makeHarness();
    const executor = makeEventCommandExecutor(
      harness.context.pipe(Context.add(PathsService, paths), Context.add(PluginContributionGraph, graph)),
      [builtInEntryForSpec(metaRecipesValidateSpec)],
    );

    // When an event step in the app and the CLI in the same directory validate the recipe
    const step = await Effect.runPromise(
      executor.run({
        command: "meta:recipes:validate",
        flags: {},
        args: { path: join(root, "tls") },
        argv: [],
        cwd: app,
      }),
    );
    const cli = Bun.spawn(
      [
        process.execPath,
        resolve(import.meta.dirname, "../../bin/lando.ts"),
        "meta",
        "recipes",
        "validate",
        join(root, "tls"),
      ],
      {
        cwd: app,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          LANDO_USER_DATA_ROOT: data,
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_USER_CONF_ROOT: join(root, "conf"),
        },
      },
    );
    const [cliCode, cliText] = await Promise.all([cli.exited, new Response(cli.stdout).text()]);

    // Then both see the user plugin's authority beside the bundled one: the same verdict
    const presented = harness.presentation.join("\n");
    expect(cliCode).toBe(1);
    expect(cliText).toContain("Multiple certificate authorities declare defaultFor");
    expect(step.exitCode).toBe(1);
    expect(presented).toContain("Multiple certificate authorities declare defaultFor");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

/** Runs a `db:import` event step whose link is replaced once approval has seen it. */
const importThroughEvent = async (swap: boolean) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-event-read-")));
  const root = join(temp, "project");
  const link = join(root, "dump.sql");
  try {
    await mkdir(root);
    await writeFile(join(temp, "approved.sql"), "approved");
    await writeFile(join(temp, "secret.txt"), "secret");
    await symlink(join(temp, "approved.sql"), link);
    const plan = withProjectEvents(
      makeAppPlanFixture({
        id: AppId.make("event-read"),
        name: "event-read",
        slug: "event-read",
        root: AbsolutePath.make(root),
        services: {},
      }),
      { "post-start": [{ lando: "db:import", args: { file: "dump.sql" } }] },
    );
    const imported: string[] = [];
    const spec: LandoCommandSpec = {
      id: "db:import",
      summary: "Import a dump.",
      namespace: "meta",
      bootstrap: "none",
      resultSchema: Schema.Unknown,
      args: { file: Args.string({ required: true }) },
      run: () =>
        prepareDumpFile({
          file: link,
          stagingDir: join(temp, "staging"),
          privateFileAccess: ownerOnlyFileAccess,
        }).pipe(
          Effect.flatMap(({ path }) => Effect.promise(() => readFile(path, "utf8"))),
          Effect.map((text) => imported.push(text)),
          Effect.scoped,
        ),
    };
    const context = makeHarness().context;
    const exit = await Effect.runPromiseExit(
      runAppEvent(plan, "post-start").pipe(
        Effect.provideService(ProjectApprovals, () =>
          Effect.promise(async () => {
            if (!swap) return;
            await unlink(link);
            await symlink(join(temp, "secret.txt"), link);
          }),
        ),
        Effect.provideService(
          EventCommandExecutor,
          makeEventCommandExecutor(context, [builtInEntryForSpec(spec)]),
        ),
        Effect.provide(context),
      ),
    );
    return { imported, error: Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
};

test("an event's db:import reads the linked file that was approved", async () => {
  expect(await importThroughEvent(false)).toEqual({ imported: ["approved"], error: undefined });
});

test("the read scope of an approved step reaches the command's file reader", async () => {
  const { imported, error } = await importThroughEvent(true);
  expect(imported).toEqual([]);
  expect(error).toMatchObject({
    _tag: "LandofileEventStepFailedError",
    outputTail: expect.stringContaining("secret.txt, which this project has no approval to read"),
  });
});
