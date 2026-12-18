import { waitForRendererOutput } from "@lando/renderer/output-drain";
import { formatPlainDocument, formatRailDocument } from "@lando/renderer/ui";

import { MessageErrorEvent, MessageInfoEvent, MessageWarnEvent } from "@lando/sdk/events";
import {
  type RendererCapabilities,
  type RendererIO,
  type RendererNarrationIO,
  streamStyle,
} from "@lando/sdk/renderer";
import { EventService, type LandoEvent, Renderer } from "@lando/sdk/services";
import type { UiDocument } from "@lando/sdk/ui";
import { DateTime, Effect, Fiber, Layer, Option, Queue } from "effect";
import { renderLandoLine } from "./format.ts";
import { startLineNarration } from "./line-narrator.ts";
import { decorated } from "./renderer-capabilities.ts";
import { outputJournalFor } from "./renderer-output-journal.ts";
import { QuietTreeLedger } from "./task-tree-quiet.ts";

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
      const writeStdout = (chunk: string | Uint8Array) =>
        writeThroughJournal(() =>
          output.writeOutput(chunk, () => io.writeStdout(chunk), io.stdoutIsTTY === true),
        ).pipe(Effect.andThen(waitForRendererOutput(io, "stdout")));
      const writeStderr = (chunk: string | Uint8Array) =>
        writeThroughJournal(() =>
          output.writeOutput(chunk, () => io.writeStderr(chunk), io.isTTY === true),
        ).pipe(Effect.andThen(waitForRendererOutput(io, "stderr")));
      return Renderer.of({
        id: "lando",
        get capabilities() {
          return getCapabilities();
        },
        message: makeMessageContract(io, getCapabilities().color),
        output: {
          stdout: writeStdout,
          stderr: writeStderr,
          document: (
            doc: UiDocument,
            options?: {
              readonly channel?: "stdout" | "stderr";
              readonly leadingNewline?: boolean;
              readonly plain?: string;
            },
          ) => {
            const channel = options?.channel ?? "stdout";
            const targetIsTTY = channel === "stderr" ? io.isTTY === true : io.stdoutIsTTY === true;
            const columns = channel === "stderr" ? io.terminalColumns : io.stdoutColumns;
            const style = streamStyle(targetIsTTY, io.colorMode);
            const body = style.styled
              ? `${options?.leadingNewline === true ? "\n" : ""}${formatRailDocument(doc, {
                  color: style.color,
                  hyperlinks: targetIsTTY && io.colorMode !== "never",
                  ...(columns === undefined ? {} : { columns }),
                })}`
              : (options?.plain ?? formatPlainDocument(doc));
            if (body.length === 0) return Effect.void;
            const chunk = body.endsWith("\n") ? body : `${body}\n`;
            return channel === "stderr" ? writeStderr(chunk) : writeStdout(chunk);
          },
        },
      });
    })(),
  );

/**
 * Narrates events one line each. Shutdown stops and joins the consumer before it drains the
 * events still queued, so an event the consumer already took is narrated first and is never
 * dropped or overtaken.
 */
export const makeLineModeConsumer = (
  io: RendererNarrationIO,
  color: boolean,
): Layer.Layer<never, never, EventService> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const events = yield* EventService;
      const queue = yield* events.subscribeQueue;
      const narrate = yield* startLineNarration(io, {
        color,
        ledger: new QuietTreeLedger(),
        write: (line) => io.writeStderr(line),
      });
      const consumer = yield* Effect.forkScoped(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            while (true) {
              const event = yield* restore(Queue.take(queue));
              yield* narrate(event);
            }
          }),
        ),
      );
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* Fiber.interrupt(consumer);
          const remaining = yield* Queue.clear(queue).pipe(Effect.option);
          if (Option.isSome(remaining)) {
            for (const event of remaining.value) yield* narrate(event);
          }
        }),
      );
    }),
  );
