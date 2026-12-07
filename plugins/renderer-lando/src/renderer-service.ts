import { waitForRendererOutput } from "@lando/renderer/output-drain";

import { MessageErrorEvent, MessageInfoEvent, MessageWarnEvent } from "@lando/sdk/events";
import {
  type RendererCapabilities,
  type RendererIO,
  type RendererNarrationIO,
  streamStyle,
} from "@lando/sdk/renderer";
import { EventService, type LandoEvent, Renderer } from "@lando/sdk/services";
import { Clock, DateTime, Effect, Fiber, Layer, Option, Queue } from "effect";
import { renderLandoLine } from "./format.ts";
import { LineNarration } from "./line-narration.ts";
import { outputJournalFor } from "./renderer-output-journal.ts";

/** Boxed notices follow the stderr terminal, or a pipe under color mode `always`. */
const decorated = (io: RendererNarrationIO): boolean => streamStyle(io.isTTY === true, io.colorMode).styled;

const nowTimestamp = (): DateTime.Utc => DateTime.nowUnsafe();

const makeMessageContract = (io: RendererNarrationIO, color: boolean) => {
  const output = outputJournalFor(io);
  const emit = (event: LandoEvent): Effect.Effect<void> =>
    Effect.sync(() => {
      const line = renderLandoLine(event, decorated(io), io.terminalColumns, color);
      if (line !== null) output.writeStderr(`${line}\n`);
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

/** Inline writes finish synchronously; a full-tail terminal hand-off settles asynchronously. */
const writeThroughJournal = (write: () => void | Promise<void>): Effect.Effect<void> =>
  Effect.suspend(() => {
    const pending = write();
    return pending === undefined ? Effect.void : Effect.promise(() => pending);
  });

export const makeLandoService = (
  io: RendererIO,
  getCapabilities: () => RendererCapabilities,
): Layer.Layer<Renderer> =>
  Layer.succeed(
    Renderer,
    (() => {
      const output = outputJournalFor(io);
      return Renderer.of({
        id: "lando",
        get capabilities() {
          return getCapabilities();
        },
        message: makeMessageContract(io, getCapabilities().color),
        output: {
          stdout: (chunk: string | Uint8Array) =>
            writeThroughJournal(() =>
              output.writeOutput(chunk, () => io.writeStdout(chunk), io.stdoutIsTTY === true),
            ).pipe(Effect.andThen(waitForRendererOutput(io, "stdout"))),
          stderr: (chunk: string | Uint8Array) =>
            writeThroughJournal(() =>
              output.writeOutput(chunk, () => io.writeStderr(chunk), io.isTTY === true),
            ).pipe(Effect.andThen(waitForRendererOutput(io, "stderr"))),
        },
      });
    })(),
  );

/**
 * Narrates events one line each. A tree's lines are held until it proves worth reading, so the
 * consumer also wakes when the oldest held tree turns slow.
 */
export const makeLineModeConsumer = (
  io: RendererNarrationIO,
  color: boolean,
): Layer.Layer<never, never, EventService> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const events = yield* EventService;
      const queue = yield* events.subscribeQueue;
      const narration = new LineNarration(
        (event) => renderLandoLine(event, decorated(io), io.terminalColumns, color),
        (line) => io.writeStderr(`${line}\n`),
      );
      const journal = outputJournalFor(io);
      journal.holdNarration(() => narration.release());
      const takeNext = Effect.gen(function* () {
        const slowAt = narration.nextSlowAt();
        if (slowAt === undefined) return Option.some(yield* Queue.take(queue));
        const wait = Math.max(0, slowAt - (yield* Clock.currentTimeMillis));
        return yield* Queue.take(queue).pipe(Effect.timeoutOption(wait));
      });
      const fiber = yield* Effect.forkScoped(
        Effect.gen(function* () {
          while (true) {
            const next = yield* takeNext;
            const now = yield* Clock.currentTimeMillis;
            if (Option.isSome(next)) narration.consume(next.value, now);
            else narration.releaseSlow(now);
          }
        }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const remaining = yield* Queue.clear(queue).pipe(Effect.option);
          const now = yield* Clock.currentTimeMillis;
          if (Option.isSome(remaining)) {
            for (const event of remaining.value) narration.consume(event, now);
          }
          yield* Fiber.interrupt(fiber);
          // A tree still open when the command ends never settled, so its lines are shown.
          narration.release();
          journal.holdNarration(undefined);
        }),
      );
    }),
  );
