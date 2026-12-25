import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import * as LandoEventService from "@lando/engine/services/event-service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { StreamFrame } from "@lando/sdk/schema";
import { EventService, Renderer, StreamFrameSink, collectExecStream } from "@lando/sdk/services";
import { Effect, Fiber, Layer, Option, Schema, Stream } from "effect";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary";
import { withRunOutput } from "../../src/cli/run-output";
import { makeInteractionService } from "../../src/interaction/service";

const timestamp = "2026-10-30T00:00:00.000Z";
const decodeFrame = (line: string) => Schema.decodeUnknownSync(StreamFrame)(JSON.parse(line));
const decodeFrames = (output: string) => output.trim().split("\n").map(decodeFrame);
const emitOutput = Effect.fnUntraced(function* () {
  const sink = yield* Effect.serviceOption(StreamFrameSink);
  if (Option.isNone(sink)) throw new Error("expected live sink");
  yield* sink.value.emit({ _tag: "stdout", kind: "bytes", chunk: "out\n" });
});
const options = {
  runtime: Layer.empty,
  rendererMode: "json",
  resultFormat: "json",
  command: "app:exec",
  streamingMode: "live",
  resultSchema: Schema.Struct({}),
  formatError: ({ error }: { readonly error: unknown }) => String(error),
  setExitCode: () => undefined,
} as const;

test.each(["human", "stdout grant"] as const)(
  "live output waits for the prompt on the %s route",
  async (route) => {
    const question = Promise.withResolvers<void>();
    const stdin = new PassThrough();
    const terminal = createBufferedRendererIO();
    const service = makeInteractionService({ stdin });
    let beforeAnswer = "";
    const io = {
      ...terminal,
      async writePrompt(chunk: string): Promise<true> {
        terminal.writeStderr(chunk);
        question.resolve();
        return true;
      },
    };
    const visible = () => terminal.stdout() + terminal.stderr();
    await runWithRendererHandling(
      withRunOutput(
        Effect.gen(function* () {
          const ask = yield* Effect.forkChild(
            service.promptAll([{ name: "name", type: "text", message: "Name" }], { interactive: true }),
          );
          yield* Effect.promise(() => question.promise);
          const frame = yield* Effect.forkChild(emitOutput(), { startImmediately: true });
          if (route === "stdout grant")
            yield* (yield* EventService).publish({
              _tag: "message.info",
              body: "background event",
              timestamp,
            });
          yield* Effect.yieldNow;
          beforeAnswer = visible();
          stdin.write("typed\n");
          yield* Fiber.join(ask);
          yield* Fiber.join(frame);
          return {};
        }),
      ),
      {
        ...options,
        rendererMode: "plain",
        resultFormat: route === "human" ? "text" : "json",
        payloadStdout: route === "stdout grant",
        io,
      },
    );
    expect(beforeAnswer).toBe("Name: ");
    if (route === "stdout grant") {
      expect(terminal.stdout()).toBe("");
      const frames = decodeFrames(terminal.stderr().slice("Name: ".length));
      expect(frames).toContainEqual({ _tag: "stdout", chunk: "out\n" });
      expect(frames).toContainEqual(expect.objectContaining({ _tag: "event", event: "message.info" }));
    } else {
      expect(visible()).toContain("out");
    }
  },
);

test("the reader can await a native live frame without painting into its prompt", async () => {
  const terminal = createBufferedRendererIO();
  const duringRead: string[] = [];
  await runWithRendererHandling(
    Effect.gen(function* () {
      const sink = yield* Effect.serviceOption(StreamFrameSink);
      if (Option.isNone(sink)) throw new Error("Expected a live stream sink.");
      const service = makeInteractionService({
        stdin: Object.assign(new PassThrough(), { isTTY: true }),
        stderr: Object.assign(new PassThrough(), { isTTY: true }),
        editorRunner: async ({ signal }) => {
          const chunk = new TextEncoder().encode("native output\n");
          await Effect.runPromise(sink.value.emit({ _tag: "stdout", kind: "bytes", chunk }), { signal });
          chunk.fill(0);
          duringRead.push(terminal.stdout());
          return { kind: "edited", content: "answer" };
        },
      });
      yield* Effect.scoped(
        service.promptAll([{ name: "notes", type: "editor", message: "Notes" }], { interactive: true }),
      ).pipe(Effect.timeout("1 second"));
      return {};
    }),
    {
      ...options,
      io: terminal,
      rendererMode: "plain",
      resultFormat: "text",
    },
  );
  expect(duringRead).toEqual([""]);
  expect(terminal.stdout()).toContain("native output\n");
});

test.each([
  { bound: "bytes", format: "json" },
  { bound: "entries", format: "json" },
  { bound: "bytes", format: "ndjson" },
] as const)(
  "prompt overflow at the $bound bound keeps one prefix and warns once in $format",
  async ({ bound, format }) => {
    const { streamingMode: _live, ...bufferedOptions } = options;
    const terminal = createBufferedRendererIO();
    const question = Promise.withResolvers<void>();
    const stdin = new PassThrough();
    const service = makeInteractionService({ stdin });
    const beforeGap = "kept\n";
    await runWithRendererHandling(
      withRunOutput(
        Effect.gen(function* () {
          const { output } = yield* Renderer;
          const ask = yield* Effect.forkChild(
            service.promptAll([{ name: "name", type: "text", message: "Name" }], { interactive: true }),
          );
          yield* Effect.promise(() => question.promise);
          if (bound === "entries") for (let entry = 0; entry < 1023; entry++) yield* output.stdout("");
          yield* output.stdout(beforeGap);
          yield* output.stderr(bound === "bytes" ? new Uint8Array(1024 * 1024) : "past the limit\n");
          yield* output.stdout("during the gap\n");
          stdin.write("typed\n");
          yield* Fiber.join(ask);
          yield* output.stdout("after release\n");
          return {};
        }),
      ),
      {
        ...bufferedOptions,
        resultFormat: format,
        io: {
          ...terminal,
          async writePrompt(chunk) {
            terminal.writeStderr(chunk);
            question.resolve();
            return true;
          },
        },
      },
    );
    const finalFrame = format === "ndjson" ? decodeFrames(terminal.stdout()).at(-1) : undefined;
    if (format === "ndjson" && finalFrame?._tag !== "result")
      throw new Error("Missing terminal result frame.");
    const envelope = finalFrame?._tag === "result" ? finalFrame.envelope : JSON.parse(terminal.stdout());
    expect(envelope.output).toEqual({ chunks: [{ _tag: "stdout", chunk: beforeGap }], truncated: true });
    expect(envelope.warnings.map(({ code }: { code: string }) => code)).toEqual([
      "LANDO_RUN_OUTPUT_TRUNCATED",
    ]);
  },
);

test("live JSON frames published messages in order and retains warnings in the last result", async () => {
  // Given
  const io = createBufferedRendererIO();
  // When
  await runWithRendererHandling(
    Effect.gen(function* () {
      const events = yield* EventService;
      yield* events.publish({ _tag: "message.info", body: "starting", timestamp });
      yield* emitOutput();
      yield* events.publish({ _tag: "message.warn", body: "check this", timestamp });
      return {};
    }),
    { ...options, io },
  );
  // Then: data may interleave, but events retain publication order and result is last.
  const frames = decodeFrames(io.stdout());
  expect(frames.filter((frame) => frame._tag === "event").map((frame) => frame.event)).toEqual([
    "message.info",
    "message.warn",
  ]);
  expect(frames.filter((frame) => frame._tag === "stdout")).toEqual([{ _tag: "stdout", chunk: "out\n" }]);
  expect(frames.filter((frame) => frame._tag === "result")).toHaveLength(1);
  expect(frames.at(-1)).toMatchObject({
    _tag: "result",
    envelope: { ok: true, warnings: [{ code: "LANDO_MESSAGE_WARN", message: "check this" }] },
  });
  expect(io.stderr()).toBe("");
});

test("live JSON replays runtime history before data and frames command lifecycle events", async () => {
  // Given: publication happens during runtime construction, before the consumer exists.
  const io = createBufferedRendererIO();
  const runtime = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* (yield* EventService).publish({ _tag: "message.info", body: "bootstrap", timestamp });
    }),
  ).pipe(Layer.provideMerge(LandoEventService.layer));
  // When
  await runWithRendererHandling(
    Effect.gen(function* () {
      yield* emitOutput();
      return {};
    }),
    {
      ...options,
      runtime,
      io,
      invocation: { commandId: "app:exec", argv: [], args: {}, flags: {}, cwd: process.cwd() },
    },
  );
  // Then
  const frames = decodeFrames(io.stdout());
  expect(frames[0]).toMatchObject({ _tag: "event", event: "message.info", payload: { body: "bootstrap" } });
  expect(frames.filter((frame) => frame._tag === "event").map((frame) => frame.event)).toEqual([
    "message.info",
    "cli-app:exec-init",
    "cli-app:exec-run",
  ]);
  expect(frames.filter((frame) => frame._tag !== "event").map((frame) => frame._tag)).toEqual([
    "stdout",
    "result",
  ]);
  expect(frames.at(-1)?._tag).toBe("result");
  expect(io.stderr()).toBe("");
});

test("live JSON drains published events before a failed terminal result", async () => {
  // Given
  const io = createBufferedRendererIO();
  const exitCodes: number[] = [];
  // When
  await runWithRendererHandling(
    Effect.gen(function* () {
      yield* (yield* EventService).publish({ _tag: "message.info", body: "before failure", timestamp });
      return yield* Effect.fail("boom");
    }),
    {
      ...options,
      io,
      setExitCode: (code) => {
        exitCodes.push(code);
      },
    },
  );
  // Then
  const frames = decodeFrames(io.stdout());
  expect(frames.map((frame) => frame._tag)).toEqual(["event", "result"]);
  expect(frames[0]).toMatchObject({ _tag: "event", event: "message.info" });
  expect(frames.at(-1)).toMatchObject({ _tag: "result", envelope: { ok: false } });
  expect(exitCodes).toEqual([1]);
  expect(io.stderr()).toBe("");
});

test("live JSON frames a desktop notification once without stderr narration", async () => {
  // Given
  const io = createBufferedRendererIO();
  // When
  await runWithRendererHandling(
    Effect.gen(function* () {
      yield* (yield* EventService).publish({ _tag: "notify.desktop", title: "Done", urgency: "success" });
      return {};
    }),
    { ...options, io },
  );
  // Then
  const frames = decodeFrames(io.stdout());
  expect(frames.map((frame) => frame._tag)).toEqual(["event", "result"]);
  expect(frames[0]).toMatchObject({ _tag: "event", event: "notify.desktop", payload: { title: "Done" } });
  expect(io.stderr()).toBe("");
});

test("live JSON drains the event published immediately before completion", async () => {
  // Given
  const io = createBufferedRendererIO();
  // When
  await runWithRendererHandling(
    Effect.gen(function* () {
      yield* (yield* EventService).publish({ _tag: "message.info", body: "last event", timestamp });
      return {};
    }),
    { ...options, io },
  );
  // Then
  expect(decodeFrames(io.stdout())).toMatchObject([
    { _tag: "event", event: "message.info", payload: { body: "last event" } },
    { _tag: "result", envelope: { ok: true } },
  ]);
});

test("live and buffered JSON event frames have identical redacted bytes", async () => {
  // Given
  const outputs: string[] = [];
  const secret = "event-frame-parity-canary";
  const { streamingMode: _live, ...baseOptions } = options;
  // When
  for (const streamingMode of [undefined, "live"] as const) {
    const io = createBufferedRendererIO();
    await runWithRendererHandling(
      Effect.gen(function* () {
        yield* (yield* EventService).publish({ _tag: "message.info", body: secret, timestamp });
        return {};
      }),
      {
        ...baseOptions,
        ...(streamingMode === undefined ? {} : { streamingMode }),
        streaming: StreamFrame,
        extraRedactionTokens: [secret],
        sourceEnv: {},
        io,
      },
    );
    outputs.push(io.stdout());
  }
  // Then
  expect(outputs[1]).toBe(outputs[0]);
  expect(outputs[1]).toContain("[redacted]");
  expect(outputs[1]).not.toContain(secret);
});

test("live jq discards child output without buffering it; notifications still reach stderr", async () => {
  const io = createBufferedRendererIO();
  await runWithRendererHandling(
    Effect.gen(function* () {
      yield* (yield* EventService).publish({ _tag: "message.info", body: "starting", timestamp });
      yield* (yield* EventService).publish({ _tag: "notify.desktop", title: "Done", urgency: "success" });
      const sink = yield* Effect.serviceOption(StreamFrameSink);
      return yield* collectExecStream(
        Stream.make(
          { kind: "stdout", chunk: new TextEncoder().encode("child stdout\n") },
          { kind: "stderr", chunk: new TextEncoder().encode("child stderr\n") },
          { exitCode: 0 },
        ),
        sink,
        { failure: () => "child did not exit" },
      );
    }),
    {
      ...options,
      resultSchema: Schema.Struct({
        exitCode: Schema.Number,
        stdout: Schema.optionalKey(Schema.String),
        stderr: Schema.optionalKey(Schema.String),
      }),
      jqExpression: ".result",
      io,
    },
  );
  expect(JSON.parse(io.stdout())).toEqual({ exitCode: 0 });
  expect(JSON.parse(io.stderr())).toMatchObject({ _tag: "notify.desktop", title: "Done" });
});

test("live event delivery does not flush a held partial data line", async () => {
  // Given
  const io = createBufferedRendererIO();
  // When
  await runWithRendererHandling(
    Effect.gen(function* () {
      const sink = yield* Effect.serviceOption(StreamFrameSink);
      if (Option.isNone(sink)) throw new Error("expected live sink");
      yield* sink.value.emit({ _tag: "stdout", kind: "bytes", chunk: "prefix" });
      yield* (yield* EventService).publish({ _tag: "message.info", body: "between chunks", timestamp });
      yield* sink.value.emit({ _tag: "stdout", kind: "bytes", chunk: "suffix\n" });
      return {};
    }),
    { ...options, io },
  );
  // Then
  const frames = decodeFrames(io.stdout());
  expect(frames.filter((frame) => frame._tag === "event")).toMatchObject([
    { _tag: "event", event: "message.info", payload: { body: "between chunks" } },
  ]);
  expect(frames.filter((frame) => frame._tag !== "event")).toMatchObject([
    { _tag: "stdout", chunk: "prefixsuffix\n" },
    { _tag: "result", envelope: { ok: true } },
  ]);
  expect(frames.at(-1)?._tag).toBe("result");
});
