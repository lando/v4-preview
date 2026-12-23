import { expect, test } from "bun:test";
import { Cause, Context, Deferred, Effect, ErrorReporter, Exit, Fiber, Stream } from "effect";
import { provideRuntime, provideRuntimeStream } from "../../src/runtime/observability.ts";

const runtime = Context.empty();
const dies = Effect.die("cleanup-defect");
/** One element, then open until the consumer stops; its cleanup dies. */
const openStream = Stream.concat(Stream.make(1), Stream.never).pipe(Stream.ensuring(dies));

/** Runs `program` under a host error reporter and returns its exit with the reasons of each report. */
const underHostReporter = async <A, E>(program: Effect.Effect<A, E>) => {
  const reports: Array<ReadonlyArray<unknown>> = [];
  const reporter: ErrorReporter.ErrorReporter = {
    [ErrorReporter.TypeId]: ErrorReporter.TypeId,
    report: ({ cause }) =>
      void reports.push(cause.reasons.map((reason) => (Cause.isDieReason(reason) ? reason.defect : reason))),
  };
  const exit = await Effect.runPromise(
    Effect.exit(program).pipe(
      Effect.provideService(ErrorReporter.CurrentErrorReporters, new Set([reporter])),
    ),
  );
  return { exit, reports };
};

test("a cleanup defect is reported once when the consumer takes what it needs", async () => {
  const { reports } = await underHostReporter(
    provideRuntimeStream(openStream, runtime).pipe(Stream.take(1), Stream.runDrain),
  );
  expect(reports).toEqual([["cleanup-defect"]]);
});

test("a cleanup defect is reported once when the consumer is interrupted", async () => {
  const { reports } = await underHostReporter(
    Effect.gen(function* () {
      const seen = yield* Deferred.make<void>();
      const consumer = yield* provideRuntimeStream(openStream, runtime).pipe(
        Stream.runForEach(() => Deferred.succeed(seen, undefined)),
        Effect.forkChild,
      );
      yield* Deferred.await(seen);
      yield* Fiber.interrupt(consumer);
    }).pipe(Effect.scoped),
  );
  expect(reports).toEqual([["cleanup-defect"]]);
});

test.each([
  ["the stream's own", Stream.make(1).pipe(Stream.ensuring(dies))],
  [
    "the stream scope's",
    Stream.unwrap(
      Effect.as(
        Effect.addFinalizer(() => dies),
        Stream.make(1),
      ),
    ),
  ],
])(
  "a defect in %s cleanup after a normal end is reported once, without the end marker",
  async (_, stream) => {
    const { reports } = await underHostReporter(Stream.runDrain(provideRuntimeStream(stream, runtime)));
    expect(reports).toEqual([["cleanup-defect"]]);
  },
);

test("a defect raised while pulling is reported once", async () => {
  const { exit, reports } = await underHostReporter(
    Stream.runDrain(provideRuntimeStream(Stream.die("pull-defect"), runtime)),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  expect(reports).toEqual([["pull-defect"]]);
});

test("a typed failure reaches the consumer and is not reported", async () => {
  const { exit, reports } = await underHostReporter(
    Stream.runDrain(provideRuntimeStream(Stream.fail("typed"), runtime)),
  );
  expect(exit).toEqual(Exit.fail("typed"));
  expect(reports).toEqual([]);
});

test("a stream consumed inside another Lando boundary leaves the report to that boundary", async () => {
  const { reports } = await underHostReporter(
    provideRuntime(provideRuntimeStream(openStream, runtime).pipe(Stream.take(1), Stream.runDrain), runtime),
  );
  expect(reports).toEqual([["cleanup-defect"]]);
});

test("cleanup that enters another Lando boundary is reported once", async () => {
  const stream = Stream.concat(Stream.make(1), Stream.never).pipe(
    Stream.ensuring(provideRuntime(dies, runtime)),
  );
  const { reports } = await underHostReporter(
    provideRuntimeStream(stream, runtime).pipe(Stream.take(1), Stream.runDrain),
  );
  expect(reports).toEqual([["cleanup-defect"]]);
});
