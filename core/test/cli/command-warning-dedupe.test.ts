import { expect, test } from "bun:test";
import { CommandWarnings, makeCommandWarnings } from "@lando/engine/services/command-warnings";
import * as LandoEventService from "@lando/engine/services/event-service";
import { RedactionService } from "@lando/redaction/service";
import { type RendererIO, createBufferedRendererIO } from "@lando/renderer/io";
import * as RendererRuntime from "@lando/renderer/runtime";
import { identityRedactor } from "@lando/sdk/command-result";
import { MessageWarnEvent } from "@lando/sdk/events";
import { CommandResultEnvelope, type CommandWarning, StreamFrame } from "@lando/sdk/schema";
import { EventService, type Renderer } from "@lando/sdk/services";
import { Context, DateTime, Effect, Fiber, Layer, References, Schema } from "effect";
import { finishCommandProgress, suspendCommandProgress } from "../../src/cli/command-progress.ts";
import { startCommandProgressConsumer } from "../../src/cli/command-progress-handoff.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";

const timestamp = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");
const ResultSchema = Schema.Struct({ done: Schema.Boolean });

const fixtureEvent = ({ message: body, ...fields }: CommandWarning) =>
  MessageWarnEvent.make({ ...fields, body, timestamp });
const publishFixtureWarning = (warning: CommandWarning) =>
  Effect.flatMap(EventService, (events) => events.publish(fixtureEvent(warning))).pipe(Effect.orDie);

const quota: CommandWarning = {
  code: "FIXTURE_QUOTA_LOW",
  message: "Quota is nearly used.",
  remediation: "Run `lando quota:raise`.",
  context: { used: "95" },
};

// A retained publisher, as a renderer or router plugin keeps the invocation's event service.
class PluginPublisher extends Context.Service<
  PluginPublisher,
  { readonly warn: (warning: CommandWarning) => Effect.Effect<void> }
>()("@lando/test/PluginPublisher") {}

const pluginLayer = Layer.effect(
  PluginPublisher,
  Effect.gen(function* () {
    const events = yield* EventService;
    return PluginPublisher.of({
      warn: (warning) => events.publish(fixtureEvent(warning)).pipe(Effect.orDie),
    });
  }),
).pipe(Layer.provideMerge(LandoEventService.layerRuntime));

/** One command that reports the same warning on the command bus twice and through a retained plugin publisher once. */
const reportQuota = Effect.gen(function* () {
  yield* publishFixtureWarning(quota);
  yield* publishFixtureWarning(quota);
  yield* (yield* PluginPublisher).warn(quota);
  return { done: true };
});

type BufferedIO = ReturnType<typeof createBufferedRendererIO>;

interface RunOptions<R> {
  readonly resultFormat: "text" | "json" | "yaml" | "ndjson";
  readonly streaming?: boolean;
  readonly runtime: Layer.Layer<Exclude<R, Renderer | EventService>, unknown>;
  /** Defaults to the `plain` renderer. */
  readonly rendererMode?: "lando" | "plain" | "json" | "verbose";
  /** The tokens the invocation already knows, as trace header values arrive. */
  readonly extraRedactionTokens?: ReadonlyArray<string>;
}

const run = async <R>(
  command: Effect.Effect<{ done: boolean }, never, R>,
  options: RunOptions<R>,
): Promise<{ readonly io: BufferedIO; readonly exitCode: number | undefined }> => {
  const io = createBufferedRendererIO();
  let exitCode: number | undefined;
  await runWithRendererHandling(command, {
    runtime: options.runtime,
    rendererMode: options.rendererMode ?? "plain",
    resultFormat: options.resultFormat,
    ...(options.streaming === true ? { streaming: StreamFrame } : {}),
    command: "warning-fixture",
    invocation: {
      commandId: "warning-fixture",
      argv: [],
      args: {},
      flags: {},
      cwd: "/fixture",
    },
    resultSchema: ResultSchema,
    io,
    sourceEnv: {},
    ...(options.extraRedactionTokens === undefined
      ? {}
      : { extraRedactionTokens: options.extraRedactionTokens }),
    render: () => "done",
    formatError: ({ error }) => String(error),
    setExitCode: (code) => {
      exitCode = code;
    },
  });
  return { io, exitCode };
};

test("machine output redacts a warning's registered token and secret-named context", async () => {
  // Given: a warning whose text carries a registered token and whose context has a secret-named key
  const secret = "warning-cli-secret-token";
  const io = createBufferedRendererIO();
  await runWithRendererHandling(
    publishFixtureWarning({
      code: "FIXTURE_SECRET",
      message: `Failed with ${secret}.`,
      remediation: `Rotate ${secret}.`,
      context: { password: "hunter2", token: secret },
      issues: [
        { path: ["services", "web", "environment", "API_TOKEN"], message: `Invalid value ${secret}.` },
      ],
    }).pipe(Effect.as({ done: true })),
    {
      runtime: pluginLayer,
      rendererMode: "plain",
      resultFormat: "json",
      command: "warning-fixture",
      resultSchema: ResultSchema,
      io,
      sourceEnv: {},
      extraRedactionTokens: [secret],
      render: () => "done",
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    },
  );

  // Then: neither the token nor the secret-named value reaches the envelope
  const envelope = Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(io.stdout()));
  expect(JSON.stringify(envelope)).not.toContain(secret);
  expect(JSON.stringify(envelope)).not.toContain("hunter2");
  expect(envelope.warnings).toEqual([
    {
      code: "FIXTURE_SECRET",
      message: "Failed with [redacted].",
      remediation: "Rotate [redacted].",
      context: { password: "[redacted]", token: "[redacted]" },
      issues: [
        { path: ["services", "web", "environment", "API_TOKEN"], message: "Invalid value [redacted]." },
      ],
    },
  ]);
});

test("a late token that expands a warning past the bound folds into the omission notice", async () => {
  // Given: a warning small enough to admit, made of many occurrences of a value the result only
  // names at serialization time
  const token = "sesame";
  const message = `${token} `.repeat(7_000);
  expect(Buffer.byteLength(message)).toBeLessThan(64 * 1024);
  const io = createBufferedRendererIO();
  await runWithRendererHandling(
    publishFixtureWarning({ code: "FIXTURE_EXPANDS", message }).pipe(Effect.as({ done: true })),
    {
      runtime: pluginLayer,
      rendererMode: "plain",
      resultFormat: "json",
      command: "warning-fixture",
      resultSchema: ResultSchema,
      io,
      sourceEnv: {},
      extraRedactionTokens: [token],
      render: () => "done",
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    },
  );

  // Then: the masked projection no longer fits, so the envelope carries one notice and no token
  const envelope = Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(io.stdout()));
  expect(envelope.warnings).toEqual([
    {
      code: "LANDO_WARNINGS_OMITTED",
      message: "1 further warnings were omitted to keep this result within its size limits.",
      remediation: "Fix the reported warnings, then re-run the command to see any that remain.",
      context: { omitted: "1" },
    },
  ]);
  expect(JSON.stringify(envelope)).not.toContain(token);
  expect(JSON.stringify(envelope)).not.toContain("FIXTURE_EXPANDS");
});

const stdoutFrames = (output: string): ReadonlyArray<StreamFrame> =>
  output
    .split("\n")
    .filter(Boolean)
    .map((line) => Schema.decodeUnknownSync(StreamFrame)(JSON.parse(line)));

test.each(["yaml", "ndjson"] as const)("structured issues survive %s result output", async (resultFormat) => {
  const token = "fixture-validation-token";
  const warning = {
    code: "FIXTURE_INVALID",
    message: "Issues remain.",
    issues: [{ path: ["API_TOKEN"], message: `Invalid value ${token}.` }],
  } satisfies CommandWarning;
  const { io } = await run(publishFixtureWarning(warning).pipe(Effect.as({ done: true })), {
    resultFormat,
    streaming: true,
    runtime: pluginLayer,
    extraRedactionTokens: [token],
  });
  const expected = [{ ...warning, issues: [{ path: ["API_TOKEN"], message: "Invalid value [redacted]." }] }];
  if (resultFormat === "yaml") {
    expect(Schema.decodeUnknownSync(CommandResultEnvelope)(Bun.YAML.parse(io.stdout())).warnings).toEqual(
      expected,
    );
  } else {
    const frames = stdoutFrames(io.stdout());
    expect(frames.find((frame) => frame._tag === "event" && frame.event === "message.warn")).toMatchObject({
      payload: { issues: expected[0]?.issues },
    });
    const result = frames.at(-1);
    expect(result?._tag === "result" ? result.envelope.warnings : undefined).toEqual(expected);
  }
  expect(io.stdout()).not.toContain(token);
});

test.each(["plain", "lando", "verbose"] as const)(
  "live %s warnings keep secret-named issue paths readable",
  async (rendererMode) => {
    const token = "fixture-narration-token";
    const { io } = await run(
      publishFixtureWarning({
        code: "FIXTURE_INVALID",
        message: "Issues remain.",
        issues: [
          { path: ["services", "web", "environment", "API_TOKEN"], message: `Invalid value ${token}.` },
        ],
      }).pipe(Effect.as({ done: true })),
      {
        resultFormat: "text",
        rendererMode,
        runtime: pluginLayer,
        extraRedactionTokens: [token],
      },
    );
    expect(io.stderr()).toContain("services.web.environment.API_TOKEN: Invalid value [redacted].");
    expect(io.stderr()).not.toContain(token);
  },
);

test("a warning published three ways is one notice, one frame, and one envelope entry", async () => {
  // Given: the same coded warning reported on the command bus twice and by a retained publisher once
  const text = await run(reportQuota, { resultFormat: "text", runtime: pluginLayer });
  expect(text.io.stderr()).toBe("⚠ Quota is nearly used. Run `lando quota:raise`.\n");
  expect(text.io.stdout()).toBe("done\n");

  const json = await run(reportQuota, { resultFormat: "json", runtime: pluginLayer });
  expect(Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(json.io.stdout())).warnings).toEqual([
    quota,
  ]);
  expect(json.io.stderr()).toBe("");

  const streamed = await run(reportQuota, { resultFormat: "json", streaming: true, runtime: pluginLayer });
  const frames = stdoutFrames(streamed.io.stdout());
  const warnEvents = frames.flatMap((frame) =>
    frame._tag === "event" && frame.event === "message.warn" ? [frame.payload] : [],
  );
  expect(warnEvents).toHaveLength(1);
  expect(warnEvents[0]).toMatchObject({
    _tag: "message.warn",
    code: "FIXTURE_QUOTA_LOW",
    context: { used: "95" },
  });
  const terminal = frames.find((frame) => frame._tag === "result");
  expect(terminal?._tag === "result" ? terminal.envelope.warnings : undefined).toEqual([quota]);

  const yaml = await run(reportQuota, { resultFormat: "yaml", runtime: pluginLayer });
  expect((Bun.YAML.parse(yaml.io.stdout()) as { warnings: unknown }).warnings).toEqual([quota]);
});

test("a warning admitted while the runtime is built is painted once when the consumer starts", async () => {
  // Given: a warning no live consumer could have seen, admitted while the runtime was built
  const runtime = Layer.effectDiscard(publishFixtureWarning(quota)).pipe(Layer.provideMerge(pluginLayer));
  // When: a text command runs
  const { io } = await run(Effect.succeed({ done: true }), { resultFormat: "text", runtime });
  // Then: it is replayed once instead of being lost to the dedupe
  expect(io.stdout()).toBe("done\n");
  expect(io.stderr()).toBe("⚠ Quota is nearly used. Run `lando quota:raise`.\n");
});

test("a bootstrap warning repeated during the command is painted once", async () => {
  // Given: the same warning admitted during runtime build and again during the command
  const runtime = Layer.effectDiscard(publishFixtureWarning(quota)).pipe(Layer.provideMerge(pluginLayer));
  // When: a text command repeats it
  const { io } = await run(
    Effect.gen(function* () {
      yield* publishFixtureWarning(quota);
      return { done: true };
    }),
    { resultFormat: "text", runtime },
  );
  // Then: the replay paints it once, and the live repeat is refused
  expect(io.stderr()).toBe("⚠ Quota is nearly used. Run `lando quota:raise`.\n");
});

const withTeardownWarning = Layer.effectDiscard(Effect.addFinalizer(() => publishFixtureWarning(quota))).pipe(
  Layer.provideMerge(pluginLayer),
);

test("replay and live painting print the redacted warning, once", async () => {
  // Given: a warning whose text carries a credential, admitted before subscription and repeated live
  const risky: CommandWarning = {
    code: "FIXTURE_CREDENTIALS",
    message: "PASSWORD=hunter2 worker is not installed",
    remediation: "Reinstall the worker.",
  };
  const runtime = Layer.effectDiscard(publishFixtureWarning(risky)).pipe(Layer.provideMerge(pluginLayer));
  // When: a text command repeats it
  const { io } = await run(
    Effect.gen(function* () {
      yield* publishFixtureWarning(risky);
      return { done: true };
    }),
    { resultFormat: "text", runtime },
  );
  // Then: people read one notice, and it is the redacted one
  expect(io.stderr()).toBe("⚠ PASSWORD=[redacted] worker is not installed Reinstall the worker.\n");
});

test("a redacted live warning is not painted a second time after the result", async () => {
  // Given: a warning whose only live delivery redacts to different text than its raw report
  const risky: CommandWarning = {
    code: "FIXTURE_CREDENTIALS",
    message: "PASSWORD=hunter2 worker is not installed",
  };
  // When: a text command publishes it once, while its consumer is subscribed
  const { io } = await run(publishFixtureWarning(risky).pipe(Effect.as({ done: true })), {
    resultFormat: "text",
    runtime: pluginLayer,
  });
  // Then: one notice, and the finish-time paint finds nothing left to repeat
  expect(io.stderr()).toBe("⚠ PASSWORD=[redacted] worker is not installed\n");
});

test("100 warnings admitted during runtime build are each painted exactly once", async () => {
  // Given: more distinct warnings than the renderer queue holds, all admitted before it subscribes
  const warnings = Array.from({ length: 100 }, (_, index) => ({
    code: `FIXTURE_FLOOD_${index}`,
    message: `Warning ${index}.`,
  }));
  const runtime = Layer.effectDiscard(
    Effect.forEach(warnings, publishFixtureWarning, { discard: true }),
  ).pipe(Layer.provideMerge(pluginLayer));
  // When: a text command runs
  const { io } = await run(Effect.succeed({ done: true }), { resultFormat: "text", runtime });
  // Then: every admitted warning is painted once, whether live or at the finish
  expect(io.stderr().split("⚠").length - 1).toBe(warnings.length);
  for (const warning of warnings) expect(io.stderr().split(`⚠ ${warning.message}\n`).length - 1).toBe(1);
});

test("two warnings whose redacted text collides are both painted and both listed", async () => {
  // Given: a warning carrying a credential and another whose original text is already the mask
  const leaking: CommandWarning = {
    code: "FIXTURE_CREDENTIALS",
    message: "PASSWORD=hunter2 worker is not installed",
  };
  const masked: CommandWarning = {
    code: "FIXTURE_CREDENTIALS",
    message: "PASSWORD=[redacted] worker is not installed",
  };
  const publishBoth = Effect.andThen(publishFixtureWarning(leaking), publishFixtureWarning(masked)).pipe(
    Effect.as({ done: true }),
  );

  // When: a text command publishes both, then a JSON one
  const text = await run(publishBoth, { resultFormat: "text", runtime: pluginLayer });
  const json = await run(publishBoth, { resultFormat: "json", runtime: pluginLayer });

  // Then: people read two notices of the same redacted text, and the envelope lists two warnings
  expect(text.io.stderr().split("⚠ PASSWORD=[redacted] worker is not installed\n").length - 1).toBe(2);
  expect(text.io.stderr()).not.toContain("hunter2");
  expect(Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(json.io.stdout())).warnings).toHaveLength(
    2,
  );
});

test.each([true, false])(
  "the lando renderer's notification subscriber never consumes a warning (isTTY=%s)",
  async (isTTY) => {
    // Given: the real lando consumer, whose notification subscriber also takes from the bus.
    // A TTY carries an external stream, so the renderer builds its task-tree consumer too.
    const base = createBufferedRendererIO({ isTTY, terminalColumns: 100 });
    const io = isTTY
      ? { ...base, externalOutputStream: { write: () => true } as unknown as NodeJS.WriteStream }
      : base;
    // When: a text command publishes one coded warning
    await runWithRendererHandling(publishFixtureWarning(quota).pipe(Effect.as({ done: true })), {
      runtime: pluginLayer,
      rendererMode: "lando",
      resultFormat: "text",
      command: "warning-fixture",
      resultSchema: ResultSchema,
      io,
      sourceEnv: {},
      render: () => "done",
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    });
    // Then: the narration surface paints it exactly once, and no subscriber swallows it
    expect(io.stderr().split("Quota is nearly used.").length - 1).toBe(1);
    expect(io.stderr()).toContain("lando quota:raise");
  },
);

test("a teardown-time warning is listed in the envelope and never painted", async () => {
  // Given: the same late warning under machine output
  // When
  const { io } = await run(Effect.succeed({ done: true }), {
    resultFormat: "json",
    runtime: withTeardownWarning,
  });
  // Then: it reaches the collector late and still lands in the envelope only
  expect(Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(io.stdout())).warnings).toEqual([quota]);
  expect(io.stderr()).toBe("");
});

const handoffRun = (options: { readonly before?: boolean; readonly inWindow?: boolean }) => {
  const collector = makeCommandWarnings();
  const io = createBufferedRendererIO();
  const coverage = { value: 0 };
  const run = Effect.gen(function* () {
    if (options.before === true) yield* publishFixtureWarning(quota);
    const consumer = yield* startCommandProgressConsumer(RendererRuntime.layerPlain(io), {
      collector,
      coverage,
      redactor: identityRedactor,
    });
    if (options.inWindow === true) yield* publishFixtureWarning(quota);
    yield* consumer.finish;
    return { stderr: io.stderr(), coverage: coverage.value, admitted: collector.ledger.count() };
  });
  return Effect.runPromise(
    Effect.scoped(run).pipe(
      Effect.provide(LandoEventService.layerRuntime),
      Effect.provideService(CommandWarnings, collector),
    ),
  );
};

const notice = "⚠ Quota is nearly used. Run `lando quota:raise`.\n";

test("a warning published after the consumer subscribes is narrated once", async () => {
  // Given / When: a warning published while the consumer is live
  const result = await handoffRun({ inWindow: true });
  // Then: one narration, and the drained count covers it
  expect(result.stderr).toBe(notice);
  expect(result.coverage).toBe(result.admitted);
});

test("a warning admitted before the subscription is seeded into it once", async () => {
  // Given: a warning admitted before any consumer existed
  // When
  const result = await handoffRun({ before: true });
  // Then
  expect(result.stderr).toBe(notice);
  expect(result.coverage).toBe(result.admitted);
});

test("a warning admitted before the subscription and repeated during it is narrated once", async () => {
  // Given: the same warning on both sides of the subscription
  // When
  const result = await handoffRun({ before: true, inWindow: true });
  // Then
  expect(result.stderr).toBe(notice);
  expect(result.coverage).toBe(result.admitted);
});

test("100 bootstrap warnings at live capacity 1 all precede the first live event", async () => {
  // Given: a bus with room for one live event, and 100 warnings admitted before any consumer
  const collector = makeCommandWarnings();
  const io = createBufferedRendererIO();
  const coverage = { value: 0 };
  const warnings = Array.from({ length: 100 }, (_, index) => ({
    code: `FIXTURE_BOOT_${index}`,
    message: `Bootstrap ${index}.`,
  }));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.forEach(warnings, publishFixtureWarning, {
          discard: true,
        });
        const consumer = yield* startCommandProgressConsumer(RendererRuntime.layerPlain(io), {
          collector,
          coverage,
          redactor: identityRedactor,
        });
        // When: one ordinary event follows the whole bootstrap block
        yield* Effect.flatMap(EventService, (events) =>
          events.publish({ _tag: "message.info", body: "live marker", timestamp }),
        );
        yield* consumer.finish;
      }),
    ).pipe(
      Effect.provide(LandoEventService.layerWith(64, {}, 1)),
      Effect.provideService(CommandWarnings, collector),
    ),
  );
  // Then: every bootstrap warning is painted once, before the live event
  expect(io.stderr().split("⚠").length - 1).toBe(warnings.length);
  for (const warning of warnings) expect(io.stderr().split(`⚠ ${warning.message}\n`).length - 1).toBe(1);
  expect(io.stderr().indexOf("live marker")).toBeGreaterThan(io.stderr().indexOf("Bootstrap 99."));
});

test("writes a teardown warning to stderr once, after the result on stdout", async () => {
  const log: string[] = [];
  const io: RendererIO = {
    writeStdout: (chunk) => {
      log.push(`out:${String(chunk)}`);
    },
    writeStderr: (chunk) => {
      log.push(`err:${String(chunk)}`);
    },
  };
  await runWithRendererHandling(Effect.succeed({ done: true }), {
    runtime: withTeardownWarning,
    rendererMode: "plain",
    resultFormat: "text",
    command: "warning-fixture",
    invocation: {
      commandId: "warning-fixture",
      argv: [],
      args: {},
      flags: {},
      cwd: "/fixture",
    },
    resultSchema: ResultSchema,
    io,
    sourceEnv: {},
    render: () => "done",
    formatError: ({ error }) => String(error),
    setExitCode: () => undefined,
  });
  expect(log).toEqual(["out:done\n", "err:⚠ Quota is nearly used. Run `lando quota:raise`.\n"]);
});

test("warnings that redact identically on both sides of the cut are both painted", async () => {
  // Given: a live warning and a teardown warning whose raw text differs but redacts the same
  const live: CommandWarning = { code: "FIXTURE_CREDENTIALS", message: "PASSWORD=hunter2 live" };
  const teardown: CommandWarning = { code: "FIXTURE_CREDENTIALS", message: "PASSWORD=hunter2 teardown" };
  const log: string[] = [];
  const io: RendererIO = {
    writeStdout: (chunk) => {
      log.push(`out:${String(chunk)}`);
    },
    writeStderr: (chunk) => {
      log.push(`err:${String(chunk)}`);
    },
  };
  const runtime = Layer.effectDiscard(
    Effect.acquireRelease(Effect.void, () => publishFixtureWarning(teardown)),
  ).pipe(Layer.provideMerge(pluginLayer));
  // When
  await runWithRendererHandling(publishFixtureWarning(live).pipe(Effect.as({ done: true })), {
    runtime,
    rendererMode: "plain",
    resultFormat: "text",
    command: "warning-fixture",
    resultSchema: ResultSchema,
    io,
    sourceEnv: {},
    render: () => "done",
    formatError: ({ error }) => String(error),
    setExitCode: () => undefined,
  });
  // Then: both are painted, each once, one before and one after the result
  const text = log.join("");
  expect(text.split("PASSWORD=[redacted]").length - 1).toBe(2);
  expect(text).not.toContain("hunter2");
  expect(log.findIndex((entry) => entry.startsWith("out:"))).toBeGreaterThan(
    log.findIndex((entry) => entry.includes("live")),
  );
  expect(log.findIndex((entry) => entry.includes("teardown"))).toBeGreaterThan(
    log.findIndex((entry) => entry.startsWith("out:")),
  );
});

test("publications around the subscription registration are each covered once", async () => {
  // Given: 20 warnings published while the consumer is being built, under aggressive yielding
  const warnings = Array.from({ length: 20 }, (_, index) => ({
    code: `FIXTURE_RACE_${index}`,
    message: `Race ${index}.`,
  }));
  const collector = makeCommandWarnings();
  const io = createBufferedRendererIO();
  const coverage = { value: 0 };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const publisher = yield* Effect.forkChild(
          Effect.forEach(warnings, publishFixtureWarning, { discard: true }),
        );
        const consumer = yield* startCommandProgressConsumer(RendererRuntime.layerPlain(io), {
          collector,
          coverage,
          redactor: identityRedactor,
        });
        yield* Fiber.join(publisher);
        yield* consumer.finish;
      }),
    ).pipe(
      Effect.provide(LandoEventService.layerWith(64, {}, 1)),
      Effect.provideService(CommandWarnings, collector),
      Effect.provideService(References.MaxOpsBeforeYield, 1),
    ),
  );
  // Then: each warning is painted exactly once, and the drain covers every admitted warning
  expect(io.stderr().split("⚠").length - 1).toBe(warnings.length);
  for (const warning of warnings) expect(io.stderr().split(`⚠ ${warning.message}\n`).length - 1).toBe(1);
  expect(coverage.value).toBe(collector.ledger.count());
});

/** One log for both streams, so a test can assert what a person saw, in order. */
const combinedLog = () => {
  const log: string[] = [];
  const io: RendererIO = {
    writeStdout: (chunk) => {
      log.push(`out:${String(chunk)}`);
    },
    writeStderr: (chunk) => {
      log.push(`err:${String(chunk)}`);
    },
  };
  return { log, io };
};

test("a warning admitted while the terminal is lent is painted once when the command finishes first", async () => {
  // Given: a warning published while the terminal is lent, and the command finishing before resume
  const { log, io } = combinedLog();
  const command = suspendCommandProgress(
    Effect.gen(function* () {
      yield* publishFixtureWarning(quota);
      yield* finishCommandProgress();
    }),
  ).pipe(Effect.as({ done: true }));
  // When
  await runWithRendererHandling(command, {
    runtime: pluginLayer,
    rendererMode: "plain",
    resultFormat: "text",
    command: "warning-fixture",
    resultSchema: ResultSchema,
    io,
    sourceEnv: {},
    render: () => "done",
    formatError: ({ error }) => String(error),
    setExitCode: () => undefined,
  });
  // Then: the capture nobody replayed is still reported, once, after the terminal result
  const text = log.join("");
  expect(text.split("Quota is nearly used.").length - 1).toBe(1);
  expect(log.findIndex((entry) => entry.startsWith("out:"))).toBeLessThan(
    log.findIndex((entry) => entry.includes("Quota is nearly used.")),
  );
});

test("a warning admitted while the terminal is lent is not repeated when the consumer resumes", async () => {
  // Given: the same warning, and a handoff that resumes normally
  const { log, io } = combinedLog();
  const command = suspendCommandProgress(publishFixtureWarning(quota)).pipe(Effect.as({ done: true }));
  // When
  await runWithRendererHandling(command, {
    runtime: pluginLayer,
    rendererMode: "plain",
    resultFormat: "text",
    command: "warning-fixture",
    resultSchema: ResultSchema,
    io,
    sourceEnv: {},
    render: () => "done",
    formatError: ({ error }) => String(error),
    setExitCode: () => undefined,
  });
  // Then: the resumed consumer paints it once, before the result, and the suffix adds nothing
  const text = log.join("");
  expect(text.split("Quota is nearly used.").length - 1).toBe(1);
  expect(log.findIndex((entry) => entry.includes("Quota is nearly used."))).toBeLessThan(
    log.findIndex((entry) => entry.startsWith("out:")),
  );
});

test("the one omission notice is painted after the result when the cap drops warnings", async () => {
  // Given: more distinct warnings than one command reports, all admitted while the terminal is lent
  const { log, io } = combinedLog();
  const flood = Array.from({ length: 101 }, (_, index) => ({
    code: `FIXTURE_CAP_${index}`,
    message: `capped ${index}`,
  }));
  const command = suspendCommandProgress(
    Effect.gen(function* () {
      yield* Effect.forEach(flood, publishFixtureWarning, { discard: true });
      yield* finishCommandProgress();
    }),
  ).pipe(Effect.as({ done: true }));
  // When
  await runWithRendererHandling(command, {
    runtime: pluginLayer,
    rendererMode: "plain",
    resultFormat: "text",
    command: "warning-fixture",
    resultSchema: ResultSchema,
    io,
    sourceEnv: {},
    render: () => "done",
    formatError: ({ error }) => String(error),
    setExitCode: () => undefined,
  });
  // Then: exactly one notice, carrying the shared wording, after the terminal result
  const text = log.join("");
  const notice = "1 further warnings were omitted to keep this result within its size limits.";
  expect(text.split(notice).length - 1).toBe(1);
  expect(log.findIndex((entry) => entry.startsWith("out:"))).toBeLessThan(
    log.findIndex((entry) => entry.includes(notice)),
  );
  expect(log.at(-1)).toContain(notice);
});

/** Registers values the way a command does after it resolves a credential. */
const registerToken = (...tokens: ReadonlyArray<string>) =>
  Effect.flatMap(Effect.serviceOption(RedactionService), (redaction) =>
    redaction._tag === "Some" ? redaction.value.registerValues(tokens) : Effect.void,
  );

test("a trace-header token is masked in a warning painted live, replayed, and after the result", async () => {
  // Given: one warning published while the runtime is built, one during the command, one at teardown,
  // all carrying a value only the invocation's token set names (a trace header value)
  const token = "trace-header-token-value";
  const warn = (phase: string): CommandWarning => ({
    code: `FIXTURE_TOKEN_${phase.toUpperCase()}`,
    message: `Request to ${token} failed (${phase}).`,
  });
  const runtime = Layer.mergeAll(
    Layer.effectDiscard(publishFixtureWarning(warn("replay"))),
    Layer.effectDiscard(Effect.addFinalizer(() => publishFixtureWarning(warn("suffix")))),
  ).pipe(Layer.provideMerge(pluginLayer));

  // When: a text command publishes the live warning
  const { io } = await run(publishFixtureWarning(warn("live")).pipe(Effect.as({ done: true })), {
    resultFormat: "text",
    runtime,
    extraRedactionTokens: [token],
  });

  // Then: all three notices are painted, and none of them carries the token
  expect(io.stderr().split("⚠").length - 1).toBe(3);
  expect(io.stderr().includes(token)).toBe(false);
  for (const phase of ["live", "replay", "suffix"])
    expect(io.stderr().includes(`Request to [redacted] failed (${phase}).`)).toBe(true);

  // And the machine document masks the same value
  const json = await run(publishFixtureWarning(warn("json")).pipe(Effect.as({ done: true })), {
    resultFormat: "json",
    runtime: pluginLayer,
    extraRedactionTokens: [token],
  });
  expect(json.io.stdout().includes(token)).toBe(false);
  expect(json.io.stderr()).toBe("");
});

test("a warning replayed after its token is registered is masked in text", async () => {
  // Given: a warning published during bootstrap, and a token registered afterwards but before the
  // consumer subscribes
  const token = "late-registered-token";
  const runtime = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* publishFixtureWarning({ code: "FIXTURE_LATE_TOKEN", message: `Worker exposed ${token}.` });
      yield* registerToken(token);
    }),
  ).pipe(Layer.provideMerge(pluginLayer));

  // When: a text command runs
  const { io } = await run(Effect.succeed({ done: true }), { resultFormat: "text", runtime });

  // Then: the replay uses the registry as it is now, not only as it was at publication
  expect(io.stderr()).toBe("⚠ Worker exposed [redacted].\n");
});

test("a warning painted after the result is masked with a token registered after it was published", async () => {
  // Given: a teardown warning and a token registered later still, so the token is unknown while the
  // warning is projected and known when the boundary paints it
  const token = "registered-after-publication";
  const runtime = Layer.effectDiscard(
    Effect.gen(function* () {
      // Finalizers run in reverse order, so the token is registered after the warning publishes.
      yield* Effect.addFinalizer(() => registerToken(token));
      yield* Effect.addFinalizer(() =>
        publishFixtureWarning({
          code: "FIXTURE_TEARDOWN_TOKEN",
          message: "Issues remain.",
          issues: [
            { path: ["services", "web", "environment", "API_TOKEN"], message: `Left behind ${token}.` },
          ],
        }),
      );
    }),
  ).pipe(Layer.provideMerge(pluginLayer));

  // When: a text command finishes and the boundary paints the suffix
  const { io } = await run(Effect.succeed({ done: true }), { resultFormat: "text", runtime });

  // Then: the paint masks the value the registry knows now
  expect(io.stderr()).toBe("⚠ Issues remain.\nservices.web.environment.API_TOKEN: Left behind [redacted].\n");
});

test.each(["json", "verbose"] as const)(
  "a teardown warning keeps its name and tag in %s output when a token matches them",
  async (rendererMode) => {
    // Given: a token equal to the event's own name, and a credential in the body, both registered
    // before the warning publishes
    const secret = "worker-credential";
    const runtime = Layer.mergeAll(
      Layer.effectDiscard(registerToken("message.warn", secret)),
      Layer.effectDiscard(
        Effect.addFinalizer(() =>
          publishFixtureWarning({ code: "FIXTURE_STRUCTURED_SUFFIX", message: `Worker rejected ${secret}.` }),
        ),
      ),
    ).pipe(Layer.provideMerge(pluginLayer));

    // When: a human command finishes and the boundary paints the warning no consumer rendered
    const { io } = await run(Effect.succeed({ done: true }), { resultFormat: "text", runtime, rendererMode });

    // Then: the structured line keeps the fixed name and tag, and still masks the credential
    if (rendererMode === "json") {
      const line = Schema.decodeUnknownSync(
        Schema.Struct({
          _tag: Schema.String,
          event: Schema.String,
          payload: Schema.Struct({
            _tag: Schema.String,
            body: Schema.String,
            code: Schema.optional(Schema.String),
          }),
        }),
      )(JSON.parse(io.stderr()));
      expect(line._tag).toBe("event");
      expect(line.event).toBe("message.warn");
      expect(line.payload._tag).toBe("message.warn");
      expect(line.payload.code).toBe("FIXTURE_STRUCTURED_SUFFIX");
      expect(line.payload.body).toBe("Worker rejected [redacted].");
    } else {
      expect(io.stderr().includes('"_tag":"message.warn"')).toBe(true);
      expect(io.stderr().includes(secret)).toBe(false);
      expect(io.stderr().includes("Worker rejected [redacted].")).toBe(true);
    }
  },
);
