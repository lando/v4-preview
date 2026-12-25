import { expect, test } from "bun:test";
import type { McpTransportError } from "@lando/sdk/errors";
import { Cause, Context, Deferred, Effect, Exit, Fiber, type Scope, Stdio, Stream } from "effect";
import { forEach as forEachChunk } from "effect/Sink";
import { TestClock } from "effect/testing";
import { withStdioConnection } from "../src/stdio-connection";
import { makeStdioClient } from "../src/testing";
import { expectMcpTransportFailure } from "./stdio-transport-test-support";

for (const outcome of ["failure", "interrupt"] as const) {
  test(`closes admission before partial setup finalizers on ${outcome}`, async () => {
    const failure = new Error("configure failed");
    const writes: string[] = [];
    const finalized: string[] = [];
    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          // Given setup that acquires a resource whose cleanup attempts a guarded write.
          const client = yield* makeStdioClient();
          const acquired = yield* Deferred.make<void>();
          const stdio = Stdio.make({
            ...client.stdio,
            stdout: () =>
              forEachChunk((chunk: string | Uint8Array) =>
                Effect.sync(() => {
                  writes.push(String(chunk));
                }),
              ),
          });
          const connection = withStdioConnection((guarded) =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() =>
                Stream.run(Stream.make("late\n"), guarded.stdout()).pipe(
                  Effect.orDie,
                  Effect.andThen(
                    Effect.sync(() => {
                      finalized.push("resource");
                    }),
                  ),
                ),
              );
              yield* Deferred.succeed(acquired, undefined);
              return yield* outcome === "failure" ? Effect.fail(failure) : Effect.never;
            }),
          ).pipe(Effect.provideService(Stdio.Stdio, stdio));
          // When configuration fails or is interrupted before setup completes.
          const fiber = yield* connection.pipe(Effect.forkScoped);
          yield* Deferred.await(acquired);
          if (outcome === "interrupt") yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }),
      ),
    );
    // Then cleanup cannot reach raw stdout and the original terminal cause survives.
    expect(finalized).toEqual(["resource"]);
    expect(writes).toEqual([]);
    if (outcome === "failure") expect(exit).toEqual(Exit.fail(failure));
    else expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  });
}

test("successful configuration stays pending after EOF until stdout ends", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        // Given configuration that starts input consumption and immediately returns.
        const client = yield* makeStdioClient();
        const configured = yield* Deferred.make<Stdio.Stdio>();
        const fiber = yield* withStdioConnection((stdio) =>
          Effect.gen(function* () {
            yield* Stream.runDrain(stdio.stdin).pipe(Effect.forkScoped);
            yield* Deferred.succeed(configured, stdio);
          }),
        ).pipe(Effect.provideService(Stdio.Stdio, client.stdio), Effect.forkScoped);
        const stdio = yield* Deferred.await(configured);
        // When input reaches EOF, the drain is still writing.
        yield* client.close;
        yield* Effect.yieldNow;
        expect(fiber.pollUnsafe()).toBeUndefined();
        // Then the session ends successfully once the last response is written and stdout ends.
        yield* Stream.run(Stream.make('{"jsonrpc":"2.0","id":1,"result":{}}\n'), stdio.stdout());
        expect(yield* Fiber.await(fiber)).toEqual(Exit.void);
        expect(yield* client.messages).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
      }),
    ),
  );
});

test("the EOF drain deadline abandons unfinished work with a transport failure", async () => {
  const finalized: string[] = [];
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        // Given work that never finishes and a client that has closed stdin.
        const client = yield* makeStdioClient();
        const started = yield* Deferred.make<Deferred.Deferred<void>>();
        const fiber = yield* withStdioConnection((stdio, inputEnded) =>
          Effect.gen(function* () {
            yield* Stream.runDrain(stdio.stdin).pipe(Effect.forkScoped);
            yield* Effect.never.pipe(
              Effect.ensuring(Stream.run(Stream.make("late\n"), stdio.stdout()).pipe(Effect.orDie)),
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  finalized.push("work");
                }),
              ),
              Effect.forkScoped,
            );
            yield* Deferred.succeed(started, inputEnded);
          }),
        ).pipe(Effect.provideService(Stdio.Stdio, client.stdio), Effect.forkScoped);
        const inputEnded = yield* Deferred.await(started);
        yield* client.close;
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(inputEnded)).toBe(true);
        // When the drain runs one moment short of, and then past, its 30 minute deadline.
        yield* TestClock.adjust("1799999 millis");
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        return { exit: yield* Fiber.await(fiber), messages: yield* client.messages };
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
  // Then the work is interrupted without any output, and the session fails with remediation.
  expect(finalized).toEqual(["work"]);
  expect(observed.messages).toEqual([]);
  expect(expectMcpTransportFailure(observed.exit)).toMatchObject({
    message: "MCP stdio requests did not finish within 30 minutes after stdin closed.",
    remediation:
      "Keep stdin open until every response arrives when a call can run longer than 30 minutes, or cancel it before closing stdin.",
  });
});

for (const ending of ["the EOF drain deadline", "an inbound transport failure"] as const) {
  test(`${ending} ends the session while setup is still stalled`, async () => {
    const observed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          // Given setup that starts reading stdin and then never completes.
          const client = yield* makeStdioClient();
          const reading = yield* Deferred.make<void>();
          const fiber = yield* withStdioConnection((stdio) =>
            Effect.gen(function* () {
              yield* Stream.runDrain(stdio.stdin).pipe(Effect.forkScoped);
              yield* Deferred.succeed(reading, undefined);
              return yield* Effect.never;
            }),
          ).pipe(Effect.provideService(Stdio.Stdio, client.stdio), Effect.forkScoped);
          yield* Deferred.await(reading);
          // When stdin closes and the drain deadline passes, or the client writes an unfinished frame.
          if (ending === "the EOF drain deadline") {
            yield* client.close;
            yield* TestClock.adjust("30 minutes");
          } else {
            yield* client.raw(new TextEncoder().encode("{"));
            yield* client.close;
          }
          return yield* Fiber.await(fiber);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
    // Then the session fails with that transport error instead of waiting for setup.
    expect(expectMcpTransportFailure(observed)?.message).toBe(
      ending === "the EOF drain deadline"
        ? "MCP stdio requests did not finish within 30 minutes after stdin closed."
        : "MCP stdio closed with an incomplete non-whitespace frame.",
    );
  });
}

class SetupRequirement extends Context.Service<SetupRequirement, { readonly ready: boolean }>()(
  "test/SetupRequirement",
) {}
class SetupFailure extends Error {
  readonly _tag = "SetupFailure";
}
const assertType = <T extends true>(value: T): T => value;
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

test("preserves configuration requirements and errors while owning Scope", () => {
  // Given setup with its own service, scoped resource and failure channel.
  const configure: (stdio: Stdio.Stdio) => Effect.Effect<void, SetupFailure, SetupRequirement | Scope.Scope> =
    () =>
      SetupRequirement.pipe(
        Effect.andThen(Effect.addFinalizer(() => Effect.void)),
        Effect.andThen(Effect.fail(new SetupFailure())),
      );
  // When the connection owns the setup scope, only Scope is removed.
  const connection = withStdioConnection(configure);
  // Then both generic channels remain exactly represented at compile time.
  assertType<Equal<Effect.Services<typeof connection>, SetupRequirement | Stdio.Stdio>>(true);
  assertType<Equal<Effect.Error<typeof connection>, SetupFailure | McpTransportError>>(true);
});
