import { orDieWithRole } from "@lando/sdk/command-result";
import type { AppPlan } from "@lando/sdk/schema";
import type { CommandSpec, ExecChunk, ExecTarget, ProviderError } from "@lando/sdk/services";
import { type Cause, Deferred, Effect, Exit, Fiber, Queue, Stream } from "effect";
import type { ProviderErrorContext } from "./engine-api.ts";
import { type SupervisedExec, cancelTtyExec, cancelWedgedExec } from "./exec-cancellation.ts";
import { execDataFrames, execEofFrame, execSignalFrame } from "./exec-control.ts";
import {
  type SupervisedTargetOptions,
  inspectSupervisedTarget,
  supervisedCommand,
  supervisionFailure,
} from "./exec-launch.ts";
import { interruptOnSignal, execStream as transportExecStream } from "./podman/exec-transport.ts";

export interface ExecSupervisionOptions extends SupervisedTargetOptions {
  readonly ctx: ProviderErrorContext;
}

/** The detached attach stays owned until cancellation has joined the helper. */
export const supervisedExecStream = (
  plan: AppPlan,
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
      const tty = command.tty === true;
      const exec: SupervisedExec = {
        api,
        ctx: options.ctx,
        plan,
        target,
        containerId,
        helper,
        nonce,
        signal: command.signal,
      };
      const output = yield* Queue.bounded<ExecChunk, ProviderError | Cause.Done>(16);
      const finished = yield* Deferred.make<void, ProviderError>();
      let completed = false;
      let execId: string | undefined;
      const disconnect = new AbortController();
      const owned: { producer?: Fiber.Fiber<void, never>; attach?: Fiber.Fiber<void, never> } = {};
      // A TTY payload owns the engine pty, so its stdin is unframed; anything else carries the
      // helper's private control frames.
      const input = tty ? undefined : yield* Queue.bounded<Uint8Array, Cause.Done>(1);
      const frames =
        input === undefined ? undefined : yield* Stream.toAsyncIterableEffect(Stream.fromQueue(input));
      const signalWritten = Promise.withResolvers<void>();
      let cancelFrame: Uint8Array | undefined;
      const stdin =
        frames === undefined
          ? undefined
          : {
              async *[Symbol.asyncIterator]() {
                for await (const frame of frames) {
                  yield frame;
                  if (frame === cancelFrame) signalWritten.resolve();
                }
              },
            };
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          if (owned.producer !== undefined) yield* Fiber.interrupt(owned.producer);
          const drain = yield* Stream.runDrain(Stream.fromQueue(output)).pipe(
            Effect.ignore,
            Effect.forkDetach,
          );
          const cleanup = Effect.gen(function* () {
            if (completed || execId === undefined) return;
            const cancelled = execId;
            if (input === undefined) {
              // The attach stays alive and draining until the supervisor has joined the payload.
              yield* cancelTtyExec(exec, cancelled, finished);
              return;
            }
            yield* Queue.clear(input);
            cancelFrame = execSignalFrame(command.signal);
            const joined = yield* Effect.exit(
              Queue.offer(input, cancelFrame).pipe(
                Effect.andThen(Effect.promise(() => signalWritten.promise)),
                Effect.timeout("250 millis"),
                Effect.andThen(Deferred.await(finished)),
                Effect.interruptible,
                Effect.timeout("4 seconds"),
              ),
            );
            if (Exit.isSuccess(joined)) return;
            disconnect.abort();
            yield* cancelWedgedExec(exec, cancelled);
          });
          const result = yield* Effect.exit(cleanup);
          disconnect.abort();
          if (owned.attach !== undefined) yield* Fiber.interrupt(owned.attach);
          yield* Fiber.interrupt(drain);
          if (input !== undefined) yield* Queue.shutdown(input);
          yield* Queue.shutdown(output);
          if (Exit.isFailure(result))
            return yield* Effect.failCause(result.cause).pipe(orDieWithRole("cleanup"));
        }),
      );
      owned.producer = yield* Effect.gen(function* () {
        if (input === undefined) return;
        if (command.stdinStream !== undefined) {
          yield* Stream.fromAsyncIterable(command.stdinStream, (cause) =>
            supervisionFailure(scope, "stdin", cause),
          ).pipe(
            Stream.runForEach((bytes) =>
              Effect.gen(function* () {
                for (const frame of execDataFrames(bytes)) yield* Queue.offer(input, frame);
              }),
            ),
          );
        }
        yield* Queue.offer(input, execEofFrame());
      }).pipe(
        Effect.catch((error) => Queue.fail(output, error)),
        Effect.asVoid,
        Effect.forkDetach,
      );
      const { signal: _signal, ...payload } = command;
      owned.attach = yield* Effect.scoped(
        transportExecStream(
          plan,
          target,
          {
            ...payload,
            command: supervisedCommand(helper, nonce, command.command, tty),
            signal: disconnect.signal,
            ...(stdin === undefined ? {} : { tty: false, stdinStream: stdin }),
          },
          {
            api,
            ctx: options.ctx,
            containerId,
            outputCancelled: () => command.signal?.aborted === true || cancelFrame !== undefined,
            onExecCreated: (id) => {
              execId = id;
            },
          },
        ).pipe(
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
