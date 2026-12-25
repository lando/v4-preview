import { orDieWithRole } from "@lando/sdk/command-result";
import type { AppPlanBase } from "@lando/sdk/schema";
import type { CommandSpec, ExecChunk, ExecTarget, ProviderError } from "@lando/sdk/services";
import { type Cause, Deferred, Effect, Exit, Fiber, Queue, Stream } from "effect";
import type { ProviderErrorContext } from "./engine-api.ts";
import { type SupervisedExec, cancelWedgedExec } from "./exec-cancellation.ts";
import { execDataFrames, execEofFrame, execResizeFrame, execSignalFrame } from "./exec-control.ts";
import {
  type SupervisedTargetOptions,
  inspectSupervisedTarget,
  supervisedCommand,
  supervisedInstanceEnded,
  supervisionFailure,
} from "./exec-launch.ts";
import { interruptOnSignal, execStream as transportExecStream } from "./podman/exec-transport.ts";

export interface ExecSupervisionOptions extends SupervisedTargetOptions {
  readonly ctx: ProviderErrorContext;
}

// A started attach that does not join this long after the SIGNAL frame is wedged.
const IN_BAND_JOIN = "4 seconds";
const SIGNAL_WRITE = "250 millis";
// The attach must finish this soon after the disconnect for the fallback to reason about the start.
const ATTACH_SETTLE = "500 millis";
// One deadline for the whole cancellation: the SIGNAL write, the join, and the fallback.
const CLEANUP_BUDGET = "6 seconds";

/**
 * One supervised exec for every user command. The engine exec is always `Tty: false`; stdin is this
 * module's framed channel, so a terminal payload (DATA/RESIZE/EOF) and a piped payload share the
 * same engine requests, the same cancellation, and the same host-death behaviour.
 */
export const supervisedExecStream = (
  plan: AppPlanBase,
  target: ExecTarget,
  command: CommandSpec,
  options: ExecSupervisionOptions,
): Stream.Stream<ExecChunk, ProviderError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const scope = { ctx: options.ctx, target };
      if (command.signal?.aborted) return yield* Effect.interrupt;
      const inspected = yield* inspectSupervisedTarget(plan, scope, options);
      const { api, containerId, helper } = inspected;
      const nonce = yield* Effect.sync(() =>
        Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex"),
      );
      // A terminal payload always names a size; an unknown one reports the conventional 80x24.
      const terminal = command.tty === true ? (command.terminalSize ?? {}) : undefined;
      const exec: SupervisedExec = {
        ...inspected,
        ctx: options.ctx,
        plan,
        target,
        nonce,
        signal: command.signal,
      };
      const output = yield* Queue.bounded<ExecChunk, ProviderError | Cause.Done>(16);
      const finished = yield* Deferred.make<void, ProviderError>();
      let completed = false;
      let execId: string | undefined;
      // Whether the engine accepted the exec start (its response head). A rejected or never-issued
      // start is what lets the cancellation fallback prove nothing launched.
      let startAccepted = false;
      const disconnect = new AbortController();
      // ONE frame channel: the transport is its only reader, so every producer's frames are
      // serialized in offer order.
      const frames = yield* Queue.bounded<Uint8Array, Cause.Done>(1);
      const stream = yield* Stream.toAsyncIterableEffect(Stream.fromQueue(frames));
      const signalWritten = Promise.withResolvers<void>();
      let cancelFrame: Uint8Array | undefined;
      const stdin = {
        async *[Symbol.asyncIterator]() {
          for await (const frame of stream) {
            yield frame;
            if (frame === cancelFrame) signalWritten.resolve();
          }
        },
      };
      const write = (frame: Uint8Array): Effect.Effect<void> =>
        Queue.offer(frames, frame).pipe(Effect.asVoid);
      const owned: {
        keyboard?: Fiber.Fiber<void, never> | undefined;
        resize?: Fiber.Fiber<void, never> | undefined;
        attach?: Fiber.Fiber<void, never> | undefined;
      } = {};
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const drain = yield* Stream.runDrain(Stream.fromQueue(output)).pipe(
            Effect.ignore,
            Effect.forkDetach,
          );
          const cleanup = Effect.gen(function* () {
            if (completed || execId === undefined) return;
            const cancelled = execId;
            // Stop both frame producers first: no DATA or RESIZE may be offered after SIGNAL.
            if (owned.keyboard !== undefined) yield* Fiber.interrupt(owned.keyboard);
            if (owned.resize !== undefined) yield* Fiber.interrupt(owned.resize);
            yield* Queue.clear(frames);
            cancelFrame = execSignalFrame(command.signal);
            const joined = yield* Effect.exit(
              Queue.offer(frames, cancelFrame).pipe(
                Effect.andThen(Effect.promise(() => signalWritten.promise)),
                Effect.timeout(SIGNAL_WRITE),
                Effect.andThen(Deferred.await(finished)),
                Effect.interruptible,
                Effect.timeout(IN_BAND_JOIN),
              ),
            );
            if (Exit.isSuccess(joined)) return;
            // The in-band channel is wedged. Disconnect, then wait for the attach to settle so the
            // fallback can tell a start the engine never accepted from one it did: a control exec
            // that finds nothing while the attach is still starting would prove nothing.
            //
            // Disconnecting also delivers a raw control-channel EOF, which the helper treats as a
            // hangup and cancels on its own. That HUP and the fallback's INT/TERM can race; both join
            // the same tree, and only the fallback's inspection proves the payload stopped.
            disconnect.abort();
            const settled = yield* Effect.exit(
              Deferred.await(finished).pipe(Effect.ignore, Effect.timeout(ATTACH_SETTLE)),
            );
            if (Exit.isFailure(settled))
              return yield* Effect.fail(supervisionFailure(scope, "cleanup-unconfirmed", settled.cause));
            if (completed) return;
            yield* cancelWedgedExec({ ...exec, execId: cancelled, startAccepted });
          });
          const result = yield* Effect.exit(
            cleanup.pipe(
              Effect.timeout(CLEANUP_BUDGET),
              Effect.catchTag("TimeoutError", (cause) =>
                Effect.fail(supervisionFailure(scope, "cleanup-unconfirmed", cause)),
              ),
            ),
          );
          disconnect.abort();
          for (const fiber of [owned.keyboard, owned.resize, owned.attach]) {
            if (fiber !== undefined) yield* Fiber.interrupt(fiber);
          }
          yield* Fiber.interrupt(drain);
          yield* Queue.shutdown(frames);
          yield* Queue.shutdown(output);
          if (Exit.isFailure(result))
            return yield* Effect.failCause(result.cause).pipe(orDieWithRole("cleanup"));
        }),
      );
      // Keyboard and resize producers are independent children: one closing never stops the other,
      // and the writer above serializes whatever they offer.
      owned.keyboard = yield* Effect.gen(function* () {
        if (command.stdinStream !== undefined) {
          yield* Stream.fromAsyncIterable(command.stdinStream, (cause) =>
            supervisionFailure(scope, "stdin", cause),
          ).pipe(
            Stream.runForEach((bytes) => Effect.forEach(execDataFrames(bytes), write, { discard: true })),
          );
        }
        yield* write(execEofFrame());
      }).pipe(
        Effect.catch((error) => Queue.fail(output, error)),
        Effect.asVoid,
        Effect.forkScoped,
      );
      owned.resize =
        command.tty === true && command.terminalResize !== undefined
          ? yield* command.terminalResize.pipe(
              Stream.runForEach((size) => {
                const frame = execResizeFrame(size);
                return frame === undefined ? Effect.void : write(frame);
              }),
              Effect.catch((error) => Queue.fail(output, error)),
              Effect.asVoid,
              Effect.forkScoped,
            )
          : undefined;
      const attachCommand: CommandSpec = {
        command: supervisedCommand(helper, nonce, command.command, terminal),
        ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
        ...(command.env === undefined ? {} : { env: command.env }),
        stdin: "inherit",
        stdinStream: stdin,
        signal: disconnect.signal,
      };
      owned.attach = yield* Effect.scoped(
        transportExecStream(plan, target, attachCommand, {
          api,
          ctx: options.ctx,
          containerId,
          outputCancelled: () => command.signal?.aborted === true || cancelFrame !== undefined,
          onExecCreated: (id) => {
            execId = id;
          },
          onExecStarted: () => {
            startAccepted = true;
          },
          instanceEnded: supervisedInstanceEnded(inspected),
        }).pipe(
          Stream.runForEach((chunk) =>
            Effect.gen(function* () {
              if ("exitCode" in chunk) completed = true;
              yield* Queue.offer(output, chunk);
            }),
          ),
        ),
      ).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            yield* Deferred.done(finished, exit);
            if (Exit.isFailure(exit)) yield* Queue.failCause(output, exit.cause);
            else yield* Queue.end(output);
          }),
        ),
        Effect.ignore,
        Effect.forkDetach,
      );
      return Stream.fromQueue(output).pipe(
        Stream.interruptWhen(interruptOnSignal(command.signal).pipe(Effect.andThen(Effect.interrupt))),
      );
    }),
  );
