import type { RendererNarrationIO } from "@lando/sdk/renderer";
import { EventService, type LandoEvent } from "@lando/sdk/services";
import { DateTime, Effect, Fiber, Layer, Option, Queue, Semaphore } from "effect";

import { TaskTreeInputController } from "./keybindings.ts";
import { startLineNarration } from "./line-narrator.ts";
import type { LiveRegionControllerOptions } from "./opentui/live-region-controller.ts";
import {
  claimOpenTuiDegradationNotice,
  recordOpenTuiSubstrateFailure,
} from "./opentui/substrate-availability.ts";
import { outputJournalFor } from "./renderer-output-journal.ts";
import { isProvisionalStartupCommand } from "./task-tree-provisional.ts";
import { QuietTreeLedger } from "./task-tree-quiet.ts";
import { type TaskTreeSession, idleSession, shouldFlushSessionOnDispose } from "./task-tree-session.ts";
import { type SessionSubstrate, commitOpenSession, routeSessionEvent } from "./task-tree-session-consume.ts";
import { type LiveRegionHandle, makeTaskTreeSubstrateHandler } from "./task-tree-substrate-handler.ts";
import { createToolingStatusPainter } from "./tooling-status.ts";
import { makeTranscriptTailController } from "./transcript-tail-controller.ts";
import { TranscriptTailReader } from "./transcript-tail-reader.ts";

const taskIdOf = (event: LandoEvent): string | undefined => {
  const value = Reflect.get(event, "taskId");
  return typeof value === "string" ? value : undefined;
};

const timestampOf = (event: LandoEvent): string => {
  const value = Reflect.get(event, "timestamp");
  return DateTime.isDateTime(value) ? String(DateTime.toEpochMillis(value)) : "";
};

/**
 * Identity of an input-published expand/collapse event as it echoes back from
 * the bus. The bus delivers a redacted copy, not the published object, so echo
 * suppression keys on the event's fields rather than on object identity.
 */
const echoKeyOf = (event: LandoEvent): string =>
  `${event._tag}\u0000${taskIdOf(event) ?? ""}\u0000${timestampOf(event)}`;

// allow: SIZE_OK — terminal ownership and its shutdown barrier share one scoped consumer closure.
export const layer = (
  io: RendererNarrationIO,
  stdout: NodeJS.WriteStream,
  createLiveRegion: (options: LiveRegionControllerOptions) => Promise<LiveRegionHandle>,
  raiseInterrupt: () => void,
  prefetchLiveRegion: () => void,
  color: boolean,
): Layer.Layer<never, never, EventService | TranscriptTailReader> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const events = yield* EventService;
      const transcriptReader = yield* TranscriptTailReader;
      const semaphore = yield* Semaphore.make(1);
      const serialized = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
        semaphore.withPermits(1)(effect);
      const journal = outputJournalFor(io);
      const queue = yield* events.subscribeQueue;
      const runtime = yield* Effect.context<never>();
      const scope = yield* Effect.scope;
      let closing = false;
      let handleResize = (_width: number, _height: number): void => {};
      let unsubscribe: (() => void) | undefined;
      let session: TaskTreeSession = idleSession();
      const toolingStatus = createToolingStatusPainter(color, undefined, () => closing);
      let active: (SessionSubstrate & { readonly dispose: () => Promise<void> }) | undefined;
      // Fed every event. Those with no live region to paint are narrated as piped output is.
      const ledger = new QuietTreeLedger();
      const line = yield* startLineNarration(io, {
        color,
        ledger,
        write: (text) => journal.writeNarration(text),
      });
      const reportDegradation = Effect.suspend(() => {
        const cause = claimOpenTuiDegradationNotice();
        return cause === undefined
          ? Effect.void
          : Effect.logDebug("OpenTUI live region unavailable; degrading to line rendering.").pipe(
              Effect.annotateLogs({ cause: String(cause) }),
            );
      });
      const runInScope = <A, E>(effect: Effect.Effect<A, E>): void => {
        if (closing) return;
        Effect.runForkWith(runtime)(
          Effect.forkIn(
            serialized(Effect.suspend(() => (closing ? Effect.void : Effect.asVoid(effect)))).pipe(
              Effect.ignore,
            ),
            scope,
          ).pipe(Effect.asVoid),
        );
      };

      const acquire = Effect.gen(function* () {
        if (active !== undefined) return active;
        const acquired = yield* Effect.tryPromise(() =>
          createLiveRegion({
            stdout,
            noColor: !color,
            width: io.terminalColumns ?? 80,
            height: io.terminalRows ?? 24,
            onResize: (width, height) => handleResize(width, height),
          }),
        ).pipe(
          Effect.tapError((cause) => Effect.sync(() => recordOpenTuiSubstrateFailure(cause))),
          Effect.option,
        );
        if (Option.isNone(acquired)) {
          yield* reportDegradation;
          return undefined;
        }
        const controller = acquired.value;
        const {
          viewModel,
          consume: consumeRenderable,
          resize,
          renderFooter,
          openSession,
          closeSession,
          dispose,
        } = makeTaskTreeSubstrateHandler(io, controller, { color, ledger });
        const transcriptTail = yield* makeTranscriptTailController({
          reader: transcriptReader,
          viewModel,
          renderFooter,
          serialize: serialized,
          isClosing: () => closing,
        });
        const input = new TaskTreeInputController(viewModel);
        const awaitingEcho = new Map<string, number>();
        const claimEcho = (event: LandoEvent): boolean => {
          const key = echoKeyOf(event);
          const pending = awaitingEcho.get(key);
          if (pending === undefined) return false;
          if (pending > 1) awaitingEcho.set(key, pending - 1);
          else awaitingEcho.delete(key);
          return true;
        };
        const transition = Effect.fnUntraced(function* (
          event: LandoEvent,
          preferredInternalId?: string,
        ): Effect.fn.Return<boolean> {
          if (closing) return false;
          const taskId = taskIdOf(event);
          if (taskId === undefined) return false;
          if (event._tag === "task.detail.expand") {
            const previousTaskId = viewModel.expandedTaskId;
            const targetId = preferredInternalId ?? taskId;
            if (previousTaskId !== targetId) viewModel.expandTask(targetId);
            const occurrenceId = viewModel.expandedTaskId;
            if (occurrenceId === undefined) return false;
            const opened = yield* transcriptTail.open(occurrenceId);
            if (!opened) {
              viewModel.collapse();
              return false;
            }
            const entered = yield* Effect.tryPromise({
              try: () => Promise.resolve(controller.enterFullTail()),
              catch: (cause) => recordOpenTuiSubstrateFailure(cause),
            }).pipe(Effect.option);
            if (Option.isNone(entered)) {
              yield* transcriptTail.close;
              if (previousTaskId === undefined) viewModel.collapse();
              else viewModel.expandTask(previousTaskId);
              renderFooter();
              return false;
            }
            renderFooter();
            return true;
          }
          if (event._tag !== "task.detail.collapse") return false;
          const exited = yield* Effect.tryPromise({
            try: () => controller.exitFullTail(),
            catch: (cause) => recordOpenTuiSubstrateFailure(cause),
          }).pipe(Effect.option);
          if (Option.isNone(exited)) {
            viewModel.expandTask(preferredInternalId ?? viewModel.expandedTaskId ?? taskId);
            yield* transcriptTail.refresh;
            return false;
          }
          yield* transcriptTail.close;
          viewModel.collapse();
          renderFooter();
          return true;
        });
        const consume = Effect.fnUntraced(function* (event: LandoEvent): Effect.fn.Return<void> {
          if (event._tag === "task.detail.expand" || event._tag === "task.detail.collapse") {
            if (!claimEcho(event)) yield* transition(event);
            return;
          }
          yield* Effect.tryPromise({
            try: () => consumeRenderable(event),
            catch: (cause) => recordOpenTuiSubstrateFailure(cause),
          }).pipe(Effect.ignore);
        });
        handleResize = (width, height) => {
          if (closing) return;
          resize(width, height);
          runInScope(transcriptTail.refresh);
        };
        const subscribe = io.subscribeInput;
        if (!closing && subscribe !== undefined) {
          unsubscribe = subscribe((raw) => {
            if (closing) return;
            if (raw.includes("\x03")) {
              raiseInterrupt();
              return;
            }
            runInScope(
              Effect.gen(function* () {
                const result = input.handleInput(raw);
                if (!result.changed) return;
                if (result.transcriptPage !== undefined) {
                  yield* transcriptTail.page(result.transcriptPage);
                  return;
                }
                if (result.events.length === 0) {
                  renderFooter();
                  return;
                }
                for (const event of result.events) {
                  if (!(yield* transition(event, result.preferredInternalId))) continue;
                  const key = echoKeyOf(event);
                  awaitingEcho.set(key, (awaitingEcho.get(key) ?? 0) + 1);
                  yield* events.publish(event);
                }
              }),
            );
          });
        }
        active = {
          color,
          controller,
          consume,
          dispose,
          viewModel,
          openSession,
          closeSession,
          transcriptTail,
        };
        journal.attach(controller);
        return active;
      });

      const consume = Effect.fnUntraced(function* (event: LandoEvent): Effect.fn.Return<void> {
        if (/^cli-.+-init$/.test(event._tag) && Reflect.get(event, "parentInvocationId") === undefined)
          prefetchLiveRegion();
        if (yield* toolingStatus.consume(event, acquire)) return;
        const routed = yield* routeSessionEvent(
          event,
          session,
          active,
          acquire,
          line,
          recordOpenTuiSubstrateFailure,
        );
        session = routed.session;
      });
      const fiber = yield* Effect.forkScoped(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            while (true) {
              const event = yield* restore(Queue.take(queue));
              yield* serialized(consume(event));
            }
          }),
        ),
      );
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closing = true;
          handleResize = () => {};
          unsubscribe?.();
          yield* Fiber.interrupt(fiber);
          const remaining = yield* Queue.clear(queue).pipe(Effect.option);
          toolingStatus.stop();
          const queued = Option.isSome(remaining) ? remaining.value : [];
          // Drain in publication order: a warning queued before a later task event must not be
          // moved behind it, and the still-open final frame commits only after everything drains.
          for (const event of queued) yield* serialized(consume(event));
          const substrate = active;
          if (substrate !== undefined && shouldFlushSessionOnDispose(session)) {
            session = yield* serialized(commitOpenSession(session, substrate, recordOpenTuiSubstrateFailure));
          }
          if (substrate !== undefined) {
            if (session.kind === "armed" && isProvisionalStartupCommand(session.commandId))
              substrate.controller.clearFooter();
            journal.detach(substrate.controller);
            yield* serialized(substrate.transcriptTail.close);
            yield* Effect.promise(() =>
              substrate.dispose().catch((cause) => recordOpenTuiSubstrateFailure(cause)),
            );
            yield* Effect.promise(() =>
              substrate.controller.dispose().catch((cause) => recordOpenTuiSubstrateFailure(cause)),
            );
          }
        }),
      );
    }),
  );
