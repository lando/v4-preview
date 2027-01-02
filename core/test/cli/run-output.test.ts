import { expect, test } from "bun:test";
import { RedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { EventError } from "@lando/sdk/errors";
import { REDACTED } from "@lando/sdk/secrets";
import { Renderer } from "@lando/sdk/services";
import { uiDocument } from "@lando/sdk/ui";
import { Context, Deferred, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { builtInEntryForSpec } from "../../src/cli/built-in-command-registry";
import { makeEventCommandExecutor } from "../../src/cli/event-command-executor";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary";
import { withPromptOutput, withRunOutput, withRunOutputOwner } from "../../src/cli/run-output";
import { pluginOwnedCommandEffect } from "../../src/cli/run-plugin-owned-command";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec";
import { recordingRenderer } from "./run-output-fixture";

const secret = "run-canary-5429";
const prefix = "run-canary-";
const tail = "5429";
const encode = (text: string) => new TextEncoder().encode(text);

test.each([
  { mode: "two strings", stdoutIsTTY: true, secondFd: "stdout", chunk: tail },
  { mode: "string and bytes", stdoutIsTTY: true, secondFd: "stdout", chunk: encode(tail) },
  { mode: "both terminal fds", stdoutIsTTY: true, secondFd: "stderr", chunk: tail },
  { mode: "separate fds", stdoutIsTTY: false, secondFd: "stderr", chunk: encode(tail) },
  { mode: "redirected stdout", stdoutIsTTY: false, secondFd: "stdout", chunk: tail },
] as const)("plugin run masks a value split across $mode", async ({ stdoutIsTTY, secondFd, chunk }) => {
  const fixture = recordingRenderer({ stdoutIsTTY });
  const interleaved = !stdoutIsTTY && secondFd === "stdout";
  const spec = {
    id: "fixture:run-output",
    resultSchema: Schema.Void,
    run: () =>
      Effect.gen(function* () {
        yield* (yield* RedactionService).registerValues([secret]);
        const { output } = yield* Renderer;
        yield* output.stdout(prefix);
        if (interleaved) yield* output.stderr("unrelated\n");
        yield* output[secondFd](chunk);
      }),
  };

  await Effect.runPromise(
    fixture.provide(pluginOwnedCommandEffect(spec, [], false)).pipe(Effect.provide(RedactionService.layer)),
  );

  expect(fixture.transcript).toEqual([
    ...(interleaved ? [{ channel: "stderr", chunk: "unrelated\n" } as const] : []),
    { channel: "stdout", chunk: REDACTED },
  ]);
});

test("messages and documents separate payloads and redact complete text, but payloads only mask values", async () => {
  const fixture = recordingRenderer();
  const unregistered = "password=not-registered";
  const writes = Effect.gen(function* () {
    const { message, output } = yield* Renderer;
    yield* output.stdout(unregistered);
    yield* output.stdout(`\n${prefix}`);
    yield* message.info(unregistered);
    yield* output.stderr(tail);
    yield* output.document(uiDocument({ title: secret }), { channel: "stderr" });
    yield* output.stdout("done\n");
  });

  await Effect.runPromise(fixture.provide(withRunOutput(writes, { redactionTokens: [secret] })));

  expect(fixture.transcript).toEqual([
    { channel: "stdout", chunk: unregistered },
    { channel: "stdout", chunk: "\n" },
    { channel: "stdout", chunk: REDACTED },
    { channel: "message", chunk: `password=${REDACTED}` },
    { channel: "stderr-document", chunk: REDACTED },
    { channel: "stdout", chunk: "done\n" },
  ]);
});

test("one consumer keeps concurrent writes whole and returns the failing message's receipt to its writer", async () => {
  const rejected = new EventError({ message: "Message was refused", remediation: "Retry the message." });
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const fixture = recordingRenderer({
        onMessage: (body) =>
          body === "refused"
            ? Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(Effect.fail(rejected)),
              )
            : Effect.void,
      });
      const writes = Effect.gen(function* () {
        const { output, message } = yield* Renderer;
        const first = yield* Effect.forkChild(
          output.stdout(`first ${prefix}`).pipe(
            Effect.andThen(message.info("refused")),
            Effect.result,
            Effect.tap(() => output.stdout(`${tail}\n`)),
          ),
        );
        yield* Deferred.await(entered);
        const second = yield* Effect.forkChild(
          message.info("accepted").pipe(Effect.andThen(output.stderr("second\n")), Effect.result),
          { startImmediately: true },
        );
        const whileBlocked = fixture.transcript.slice();
        yield* Deferred.succeed(resume, undefined);
        return { first: yield* Fiber.join(first), second: yield* Fiber.join(second), whileBlocked };
      });
      const results = yield* fixture.provide(withRunOutput(writes, { redactionTokens: [secret] }));
      return { ...results, transcript: fixture.transcript };
    }).pipe(Effect.timeout("2 seconds")),
  );

  expect(outcome.whileBlocked).toEqual([
    { channel: "stdout", chunk: "first " },
    { channel: "stdout", chunk: REDACTED },
  ]);
  expect(outcome.first).toMatchObject({ _tag: "Failure", failure: rejected });
  expect(outcome.second._tag).toBe("Success");
  expect(outcome.transcript.slice(2, 3)).toEqual([{ channel: "message", chunk: "accepted" }]);
  expect(outcome.transcript.slice(3)).toEqual(
    expect.arrayContaining([
      { channel: "stderr", chunk: "second\n" },
      { channel: "stdout", chunk: "\n" },
    ]),
  );
  expect(outcome.transcript).toHaveLength(5);
});

test("finalizer bytes flush exactly, including invalid UTF-8 and an incomplete prefix", async () => {
  const fixture = recordingRenderer();
  const bytes = new Uint8Array([0xff, 0xfe, 0x00, ...encode(prefix)]);
  const writes = Effect.gen(function* () {
    const { output } = yield* Renderer;
    yield* Effect.addFinalizer(() => output.stdout(bytes));
  });

  await Effect.runPromise(fixture.provide(withRunOutput(writes, { redactionTokens: [secret] })));

  const chunks = fixture.transcript.map(({ channel, chunk }) => {
    expect(channel).toBe("stdout");
    expect(chunk).toBeInstanceOf(Uint8Array);
    return Buffer.from(chunk);
  });
  expect(Buffer.concat(chunks)).toEqual(Buffer.from(bytes));
});

test("a producer's child finalizer writes before the owner closes", async () => {
  const fixture = recordingRenderer();
  const write = Effect.gen(function* () {
    const { output } = yield* Renderer;
    const started = yield* Deferred.make<void>();
    yield* Effect.forkChild(
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(output.stdout("child finalizer\n")),
      ),
    );
    yield* Deferred.await(started);
  });

  await Effect.runPromise(fixture.provide(withRunOutput(write)));

  expect(fixture.transcript).toEqual([{ channel: "stdout", chunk: "child finalizer\n" }]);
});

test("interrupting a writer waiting on backpressure does not abandon its admitted output", async () => {
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const fixture = recordingRenderer({
        waitForWrite: (chunk) =>
          chunk === "blocked"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(ready)))
            : Effect.void,
      });
      yield* fixture.provide(
        withRunOutput(
          Effect.gen(function* () {
            const { output } = yield* Renderer;
            const writer = yield* Effect.forkChild(output.stdout("blocked"));
            yield* Deferred.await(entered);
            yield* Fiber.interrupt(writer);
            yield* Deferred.succeed(ready, undefined);
            yield* output.stdout("next");
          }),
        ),
      );
      return fixture.transcript;
    }).pipe(Effect.timeout("2 seconds")),
  );

  expect(outcome).toEqual([
    { channel: "stdout", chunk: "blocked" },
    { channel: "stdout", chunk: "next" },
  ]);
});

test("sibling event steps under a built-in share the invocation stream without admitting a silent step", async () => {
  const io = createBufferedRendererIO({ stdoutIsTTY: true, isTTY: true });
  const entry = (id: string, write: (renderer: Renderer["Service"]) => Effect.Effect<void>) =>
    builtInEntryForSpec({
      id: `meta:test:${id}`,
      namespace: "meta",
      bootstrap: "none",
      summary: "Write run output.",
      resultSchema: Schema.Void,
      run: () => Effect.flatMap(Renderer, write),
    } satisfies LandoCommandSpec);
  const first = entry("prefix", (renderer) => renderer.output.stdout(prefix));
  const silent = entry("silent", ({ output, message }) =>
    Effect.andThen(output.stderr("hidden\n"), message.info("hidden").pipe(Effect.orDie)).pipe(
      Effect.andThen(output.document(uiDocument({ title: "hidden" }))),
    ),
  );
  const last = entry("tail", (renderer) => renderer.output.stderr(tail));
  const run = Effect.gen(function* () {
    const renderer = yield* Renderer;
    const runtime = Context.make(Context.Service<unknown>("test/run-output"), {}).pipe(
      Context.add(Renderer, renderer),
    );
    const executor = makeEventCommandExecutor(runtime, [first, silent, last]);
    for (const [entry, suppress] of [
      [first, false],
      [silent, true],
      [last, false],
    ] as const) {
      yield* executor.run({
        command: entry.meta.id,
        args: {},
        flags: {},
        argv: [],
        cwd: process.cwd(),
        redactionTokens: [secret],
        silent: suppress,
      });
    }
  });

  await runWithRendererHandling(run, {
    command: "meta:test:event-owner",
    io,
    rendererMode: "plain",
    runtime: RedactionService.layer,
    resultSchema: Schema.Void,
    formatError: ({ error }) => String(error),
    setExitCode: () => undefined,
  });

  expect(io.stdout()).toBe(REDACTED);
  expect(io.stderr()).toBe("");
});

test.each([
  { mode: "same terminal", stdoutIsTTY: true },
  { mode: "separate fds", stdoutIsTTY: false },
] as const)(
  "a prompt ending in a possible secret prefix shows in full after the hold ($mode)",
  async ({ stdoutIsTTY }) => {
    const fixture = recordingRenderer({ stdoutIsTTY });
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const written = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const writes = Effect.gen(function* () {
          const { output } = yield* Renderer;
          yield* output.stdout("started");
          yield* Deferred.succeed(written, undefined);
          yield* Deferred.await(release);
        });
        const running = yield* Effect.forkChild(
          fixture.provide(withRunOutput(writes, { redactionTokens: ["dH-secret-value"] })),
        );
        yield* Deferred.await(written);
        const beforeExpiry = fixture.transcript.map(({ chunk }) => String(chunk)).join("");
        yield* TestClock.adjust("500 millis");
        yield* Effect.yieldNow;
        const afterExpiry = fixture.transcript.map(({ chunk }) => String(chunk)).join("");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(running);
        return { beforeExpiry, afterExpiry };
      }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("2 seconds")),
    );

    expect(outcome.beforeExpiry).toBe("starte");
    expect(outcome.afterExpiry).toBe("started");
  },
);

test("a secret completing after the hold expires stays masked in run output", async () => {
  const fixture = recordingRenderer();
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writes = Effect.gen(function* () {
        const { output } = yield* Renderer;
        yield* output.stdout("started");
        yield* Deferred.succeed(written, undefined);
        yield* Deferred.await(release);
        yield* output.stdout("H-secret-value\n");
      });
      const running = yield* Effect.forkChild(
        fixture.provide(withRunOutput(writes, { redactionTokens: ["dH-secret-value"] })),
      );
      yield* Deferred.await(written);
      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(running);
      return fixture.transcript.map(({ chunk }) => String(chunk)).join("");
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("2 seconds")),
  );

  expect(outcome).toBe(`started${REDACTED}\n`);
});

test("a prompt lease delays expiry without flooding the output queue", async () => {
  const fixture = recordingRenderer();
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const leaseEntered = yield* Deferred.make<void>();
      const releaseLease = yield* Deferred.make<void>();
      const writes = Effect.gen(function* () {
        const { output } = yield* Renderer;
        yield* output.stdout("started");
        yield* withPromptOutput(() =>
          Deferred.succeed(leaseEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseLease))),
        );
        yield* output.stdout(" after\n");
      });
      const running = yield* Effect.forkChild(
        fixture.provide(withRunOutput(writes, { redactionTokens: ["dH-secret-value"] })),
      );
      yield* Deferred.await(leaseEntered);
      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      yield* TestClock.adjust("10 seconds");
      yield* Effect.yieldNow;
      const duringLease = fixture.transcript.map(({ chunk }) => String(chunk)).join("");
      yield* Deferred.succeed(releaseLease, undefined);
      yield* Fiber.join(running);
      return { duringLease, after: fixture.transcript.map(({ chunk }) => String(chunk)).join("") };
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("2 seconds")),
  );

  // The held tail waits out the lease, then shows; later output is not
  // dropped as queue overflow.
  expect(outcome.duringLease).toBe("starte");
  expect(outcome.after).toBe("started after\n");
});

test.each(["envelope", "frames", "report"] as const)(
  "the %s route never expires a held prefix into its capture",
  async (kind) => {
    const fixture = recordingRenderer();
    const captured: string[] = [];
    const route =
      kind === "envelope"
        ? {
            kind,
            collect: (_fd: "stdout" | "stderr", chunk: string) => captured.push(chunk),
            markTruncated: () => {},
          }
        : kind === "frames"
          ? {
              kind,
              sinks: {
                payload: {
                  emit: (frame: { readonly chunk: string | Uint8Array }) =>
                    Effect.sync(() => {
                      captured.push(
                        typeof frame.chunk === "string" ? frame.chunk : new TextDecoder().decode(frame.chunk),
                      );
                    }),
                  barrier: () => Effect.void,
                },
                document: { emit: () => Effect.void },
              },
            }
          : { kind };
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const written = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const writes = Effect.gen(function* () {
          yield* (yield* RedactionService).registerValues(["split-secret-value"]);
          const { output } = yield* Renderer;
          yield* output.stdout("split-");
          yield* Deferred.succeed(written, undefined);
          yield* Deferred.await(release);
          yield* output.stdout("decision\n");
        });
        const running = yield* Effect.forkChild(
          fixture.provide(withRunOutputOwner(withRunOutput(writes), route)),
        );
        yield* Deferred.await(written);
        yield* TestClock.adjust("5 seconds");
        yield* Effect.yieldNow;
        const duringPause = captured.join("");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(running);
        return { duringPause, captured: captured.join("") };
      }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("2 seconds")),
    );

    expect(outcome.duringPause).toBe("");
    // The divergent completion captures exactly, with no expiry sentinel
    // spliced in; the report route discards payload entirely.
    expect(outcome.captured).toBe(kind === "report" ? "" : "split-decision\n");
  },
);

test("a throwing delivery still arms expiry for the held tail", async () => {
  let refuse = true;
  const fixture = recordingRenderer({
    waitForWrite: (chunk) => {
      if (refuse && chunk === "starte") {
        refuse = false;
        return Effect.die(new Error("terminal refused"));
      }
      return Effect.void;
    },
  });
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writes = Effect.gen(function* () {
        const { output } = yield* Renderer;
        yield* Effect.exit(output.stdout("started"));
        yield* Deferred.succeed(written, undefined);
        yield* Deferred.await(release);
      });
      const running = yield* Effect.forkChild(
        fixture.provide(withRunOutput(writes, { redactionTokens: ["dH-secret-value"] })),
      );
      yield* Deferred.await(written);
      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const afterExpiry = fixture.transcript.map(({ chunk }) => String(chunk)).join("");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(running);
      return afterExpiry;
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("2 seconds")),
  );

  expect(outcome).toBe("started");
});

test("a refused write on separate fds retries downstream without re-feeding the inner matcher", async () => {
  let refuse = true;
  const fixture = recordingRenderer({
    stdoutIsTTY: false,
    waitForWrite: (chunk) => {
      if (refuse && chunk === "starte") {
        refuse = false;
        return Effect.die(new Error("terminal refused"));
      }
      return Effect.void;
    },
  });
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writes = Effect.gen(function* () {
        const { output } = yield* Renderer;
        yield* Effect.exit(output.stdout("started"));
        yield* Deferred.succeed(written, undefined);
        yield* Deferred.await(release);
        yield* output.stdout("H-secret-value\n");
      });
      const running = yield* Effect.forkChild(
        fixture.provide(withRunOutput(writes, { redactionTokens: ["dH-secret-value"] })),
      );
      yield* Deferred.await(written);
      const afterRefusal = fixture.transcript.map(({ chunk }) => String(chunk)).join("");
      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const afterRetry = fixture.transcript.map(({ chunk }) => String(chunk)).join("");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(running);
      return {
        afterRefusal,
        afterRetry,
        final: fixture.transcript.map(({ chunk }) => String(chunk)).join(""),
      };
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("2 seconds")),
  );

  expect(outcome.afterRefusal).toBe("");
  // The visible prefix prints exactly once: the retry drains the inner
  // layer's queued run instead of feeding "starte" through it again.
  expect(outcome.afterRetry).toBe("started");
  expect(outcome.final).toBe(`started${REDACTED}\n`);
});

test("a refused expiry tail on separate fds retries during the quiet wait", async () => {
  let refuse = true;
  const fixture = recordingRenderer({
    stdoutIsTTY: false,
    waitForWrite: (chunk) => {
      if (refuse && chunk === "d") {
        refuse = false;
        return Effect.die(new Error("terminal refused"));
      }
      return Effect.void;
    },
  });
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writes = Effect.gen(function* () {
        const { output } = yield* Renderer;
        yield* output.stdout("started");
        yield* Deferred.succeed(written, undefined);
        yield* Deferred.await(release);
        yield* output.stdout("H-secret-value\n");
      });
      const running = yield* Effect.forkChild(
        fixture.provide(withRunOutput(writes, { redactionTokens: ["dH-secret-value"] })),
      );
      const text = () => fixture.transcript.map(({ chunk }) => String(chunk)).join("");
      yield* Deferred.await(written);
      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const afterRefusal = text();
      yield* TestClock.adjust("499 millis");
      yield* Effect.yieldNow;
      const beforeRetry = text();
      yield* TestClock.adjust("1 millis");
      yield* Effect.yieldNow;
      const afterRetry = text();
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(running);
      return { afterRefusal, beforeRetry, afterRetry, final: text() };
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("2 seconds")),
  );

  expect(outcome.afterRefusal).toBe("starte");
  expect(outcome.beforeRetry).toBe("starte");
  expect(outcome.afterRetry).toBe("started");
  expect(outcome.final).toBe(`started${REDACTED}\n`);
});

test("a fresh prompt tail on separate fds gets its own quiet period", async () => {
  const fixture = recordingRenderer({ stdoutIsTTY: false });
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const firstWritten = yield* Deferred.make<void>();
      const firstRelease = yield* Deferred.make<void>();
      const secondWritten = yield* Deferred.make<void>();
      const secondRelease = yield* Deferred.make<void>();
      const writes = Effect.gen(function* () {
        const { output } = yield* Renderer;
        yield* output.stdout("started");
        yield* Deferred.succeed(firstWritten, undefined);
        yield* Deferred.await(firstRelease);
        yield* output.stdout("H-secret-value\n");
        yield* output.stdout("started");
        yield* Deferred.succeed(secondWritten, undefined);
        yield* Deferred.await(secondRelease);
      });
      const running = yield* Effect.forkChild(
        fixture.provide(withRunOutput(writes, { redactionTokens: ["dH-secret-value"] })),
      );
      const text = () => fixture.transcript.map(({ chunk }) => String(chunk)).join("");
      yield* Deferred.await(firstWritten);
      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const first = text();
      yield* Deferred.succeed(firstRelease, undefined);
      yield* Deferred.await(secondWritten);
      const secondHeld = text();
      yield* TestClock.adjust("499 millis");
      yield* Effect.yieldNow;
      const secondStillHeld = text();
      yield* TestClock.adjust("1 millis");
      yield* Effect.yieldNow;
      const secondReleased = text();
      yield* Deferred.succeed(secondRelease, undefined);
      yield* Fiber.join(running);
      return { first, secondHeld, secondStillHeld, secondReleased };
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("2 seconds")),
  );

  expect(outcome.first).toBe("started");
  expect(outcome.secondHeld).toBe(`started${REDACTED}\nstarte`);
  expect(outcome.secondStillHeld).toBe(outcome.secondHeld);
  expect(outcome.secondReleased).toBe(`started${REDACTED}\nstarted`);
});
