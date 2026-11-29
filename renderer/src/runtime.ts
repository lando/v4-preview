import { MessageErrorEvent, MessageInfoEvent, MessageWarnEvent } from "@lando/sdk/events";
import {
  RENDERER_CAPABILITIES_COLOR,
  RENDERER_CAPABILITIES_NONE,
  RENDERER_CAPABILITIES_VERBOSE_TTY,
  type RendererCapabilities,
  renderJsonLine,
  renderPlainLine,
  renderVerboseLine,
} from "@lando/sdk/renderer";
import { EventService, type LandoEvent, Renderer } from "@lando/sdk/services";
import { DateTime, Effect, Fiber, Layer, Option, Queue } from "effect";

import { type RendererIO, type RendererNarrationIO, withStdioTerminalNewlines } from "./io.ts";
import { waitForRendererOutput } from "./output-drain.ts";

type LineFormatter = (event: LandoEvent) => string | null;

const layerEventConsumer = (handle: (event: LandoEvent) => void): Layer.Layer<never, never, EventService> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const events = yield* EventService;
      const queue = yield* events.subscribeQueue;
      const consumer = Effect.gen(function* () {
        while (true) {
          handle(yield* Queue.take(queue));
        }
      });
      const fiber = yield* Effect.forkScoped(consumer);
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* Fiber.interrupt(fiber);
          const remaining = yield* Queue.clear(queue).pipe(Effect.option);
          if (Option.isSome(remaining)) {
            for (const event of remaining.value) handle(event);
          }
        }),
      );
    }),
  );

const layerRenderer = (
  formatter: LineFormatter,
  io: RendererNarrationIO,
): Layer.Layer<never, never, EventService> =>
  layerEventConsumer((event) => {
    const line = formatter(event);
    if (line !== null) io.writeStderr(`${line}\n`);
  });

export const layerPlain = (io: RendererNarrationIO): Layer.Layer<never, never, EventService> =>
  layerRenderer(renderPlainLine, io);

export const layerJson = (io: RendererNarrationIO): Layer.Layer<never, never, EventService> =>
  layerRenderer(renderJsonLine, withStdioTerminalNewlines(io, false));

export const layerJsonNotification = (io: RendererNarrationIO): Layer.Layer<never, never, EventService> =>
  layerRenderer(
    (event) => (event._tag === "notify.desktop" ? JSON.stringify(event) : null),
    withStdioTerminalNewlines(io, false),
  );

export const layerVerbose = (io: RendererNarrationIO): Layer.Layer<never, never, EventService> =>
  layerRenderer(renderVerboseLine, io);

export const drainRendererSync = (
  formatter: LineFormatter,
  io: RendererNarrationIO,
  events: ReadonlyArray<LandoEvent>,
): void => {
  for (const event of events) {
    const line = formatter(event);
    if (line !== null) io.writeStderr(`${line}\n`);
  }
};

export const renderPlain = (io: RendererNarrationIO, events: ReadonlyArray<LandoEvent>): void =>
  drainRendererSync(renderPlainLine, io, events);

export const renderJson = (io: RendererNarrationIO, events: ReadonlyArray<LandoEvent>): void =>
  drainRendererSync(renderJsonLine, withStdioTerminalNewlines(io, false), events);

const nowTimestamp = (): DateTime.Utc => DateTime.nowUnsafe();

/**
 * Build a renderer's `message.{info,warn,error}` contract: each severity is
 * encoded as the canonical `message.*` event, formatted by the mode's line
 * formatter, and written to stderr like every other narration line. The output
 * is byte-identical to the event-consumer path so imperative and published
 * messages render the same way.
 */
const makeMessageContract = (formatter: LineFormatter, io: RendererNarrationIO) => {
  const emit = (event: LandoEvent): Effect.Effect<void> =>
    Effect.sync(() => {
      const line = formatter(event);
      if (line !== null) io.writeStderr(`${line}\n`);
    });
  return {
    info: (body: string): Effect.Effect<void> =>
      emit(MessageInfoEvent.make({ body, timestamp: nowTimestamp() })),
    warn: (body: string): Effect.Effect<void> =>
      emit(MessageWarnEvent.make({ body, timestamp: nowTimestamp() })),
    error: (body: string, remediation?: string): Effect.Effect<void> =>
      emit(
        MessageErrorEvent.make(
          remediation === undefined
            ? { body, timestamp: nowTimestamp() }
            : { body, remediation, timestamp: nowTimestamp() },
        ),
      ),
  };
};

/**
 * Raw `output.{stdout,stderr}` channel: chunks are written verbatim (no glyph
 * or newline injection), unlike `message.*`. Carries already-formatted command
 * results (stdout) and process-level failure diagnostics (stderr).
 */
const makeOutputChannel = (io: RendererIO) => ({
  stdout: (chunk: string | Uint8Array): Effect.Effect<void> =>
    Effect.sync(() => io.writeStdout(chunk)).pipe(Effect.andThen(waitForRendererOutput(io, "stdout"))),
  stderr: (chunk: string | Uint8Array): Effect.Effect<void> =>
    Effect.sync(() => io.writeStderr(chunk)).pipe(Effect.andThen(waitForRendererOutput(io, "stderr"))),
});

const capabilitiesForFallback = (id: "plain" | "json" | "verbose", io: RendererIO): RendererCapabilities => {
  // Verbose colors a TTY, and a pipe when CLICOLOR_FORCE is on. JSON and plain stay
  // monochrome. Live regions stay off because both color-only snapshots say so.
  if (id !== "verbose" || io.noColor === true) return RENDERER_CAPABILITIES_NONE;
  if (io.isTTY === true) return RENDERER_CAPABILITIES_VERBOSE_TTY;
  if (io.forceColor === true) return RENDERER_CAPABILITIES_COLOR;
  return RENDERER_CAPABILITIES_NONE;
};

export const makePlainRenderer = (io: RendererIO) =>
  Renderer.of({
    id: "plain" as const,
    get capabilities(): RendererCapabilities {
      return capabilitiesForFallback("plain", io);
    },
    message: makeMessageContract(renderPlainLine, io),
    output: makeOutputChannel(io),
  });

export const makeJsonRenderer = (io: RendererIO) => {
  const machineIO = withStdioTerminalNewlines(io, false);
  return Renderer.of({
    id: "json" as const,
    get capabilities(): RendererCapabilities {
      return capabilitiesForFallback("json", machineIO);
    },
    message: makeMessageContract(renderJsonLine, machineIO),
    output: makeOutputChannel(machineIO),
  });
};

export const makeVerboseRenderer = (io: RendererIO) =>
  Renderer.of({
    id: "verbose" as const,
    get capabilities(): RendererCapabilities {
      return capabilitiesForFallback("verbose", io);
    },
    message: makeMessageContract(renderVerboseLine, io),
    output: makeOutputChannel(io),
  });

export const layerPlainService = (io: RendererIO): Layer.Layer<Renderer> =>
  Layer.succeed(Renderer, makePlainRenderer(io));

export const layerJsonService = (io: RendererIO): Layer.Layer<Renderer> =>
  Layer.succeed(Renderer, makeJsonRenderer(io));

export const layerVerboseService = (io: RendererIO): Layer.Layer<Renderer> =>
  Layer.succeed(Renderer, makeVerboseRenderer(io));
