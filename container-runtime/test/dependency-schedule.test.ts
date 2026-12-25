import { describe, expect, test } from "bun:test";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";

import type {
  ScheduleEdge,
  ScheduleGraph,
  ScheduleHandlers,
  ScheduleOutcome,
  ScheduleResult,
} from "../src/dependency-schedule.ts";

interface RecordedCall {
  readonly id: string;
  readonly blockedBy: ReadonlyArray<string>;
}

const succeededOutcome: ScheduleOutcome = "succeeded";
const schedulerModule = import("@lando/container-runtime/dependency-schedule").catch(() => undefined);

const loadScheduler = async () => {
  const module = await schedulerModule;
  expect(module).toBeDefined();
  if (module === undefined) throw new TypeError("dependency scheduler implementation is missing");
  return module.runDependencySchedule;
};

const makeGraph = (
  ids: ReadonlyArray<string>,
  edges: ReadonlyArray<ScheduleEdge> = [],
): ScheduleGraph<string> => ({
  nodes: ids.map((id) => ({ id, value: id })),
  edges,
});

const makeRun =
  (
    outcomes: Readonly<Record<string, ScheduleOutcome>>,
    calls: RecordedCall[],
  ): ScheduleHandlers<string, never, never>["run"] =>
  (node, blockedBy) =>
    Effect.sync(() => {
      calls.push({ id: node.id, blockedBy: [...blockedBy] });
      return outcomes[node.id] ?? "succeeded";
    });

const execute = async <E>(
  graph: ScheduleGraph<string>,
  handlers: ScheduleHandlers<string, E, never>,
): Promise<ScheduleResult> => {
  const runDependencySchedule = await loadScheduler();
  return Effect.runPromise(runDependencySchedule(graph, handlers));
};

const makeConcurrencyRecorder = () => {
  const calls: string[] = [];
  let active = 0;
  let peak = 0;
  const run: ScheduleHandlers<string, never, never>["run"] = Effect.fnUntraced(function* (node) {
    calls.push(node.id);
    active += 1;
    peak = Math.max(peak, active);
    yield* Effect.yieldNow;
    active -= 1;
    return succeededOutcome;
  });
  return { calls, peak: () => peak, run };
};

const heldSchedule = (ids: readonly string[], outcomes: Readonly<Record<string, ScheduleOutcome>> = {}) => {
  const latches = new Map(
    ids.map((id) => [
      id,
      {
        started: Deferred.makeUnsafe<void>(),
        release: Deferred.makeUnsafe<void>(),
        finished: Deferred.makeUnsafe<void>(),
      },
    ]),
  );
  const latch = (id: string) => {
    const found = latches.get(id);
    if (found === undefined) throw new Error(`Missing scheduler latch: ${id}`);
    return found;
  };
  const calls: RecordedCall[] = [];
  const finalized: string[] = [];
  let peak = 0;
  const run: ScheduleHandlers<string, never, never>["run"] = Effect.fnUntraced(function* (node, blockedBy) {
    calls.push({ id: node.id, blockedBy });
    peak = Math.max(peak, calls.length - finalized.length);
    return yield* Deferred.succeed(latch(node.id).started, undefined).pipe(
      Effect.andThen(Deferred.await(latch(node.id).release)),
      Effect.as(outcomes[node.id] ?? (blockedBy.length > 0 ? "blocked" : "succeeded")),
      Effect.ensuring(
        Effect.sync(() => finalized.push(node.id)).pipe(
          Effect.andThen(Deferred.succeed(latch(node.id).finished, undefined)),
        ),
      ),
    );
  });
  return {
    run,
    calls,
    finalized,
    peak: () => peak,
    finished: (id: string) => Deferred.await(latch(id).finished),
    started: (id: string) => Deferred.await(latch(id).started),
    release: (id: string) => Deferred.succeed(latch(id).release, undefined),
  };
};

const required = (predecessor: string, dependent: string): ScheduleEdge => ({
  predecessor,
  dependent,
  required: true,
});

const within = <A, E, R>(effect: Effect.Effect<A, E, R>, message: string) =>
  Effect.timeoutOrElse(effect, {
    duration: "1 second",
    orElse: () => Effect.die(new Error(message)),
  });

describe("dependency schedule", () => {
  test("runs a dependent after an optional predecessor settles as failed", async () => {
    // Given
    const calls: RecordedCall[] = [];
    const graph = makeGraph(
      ["dependent", "predecessor"],
      [{ predecessor: "predecessor", dependent: "dependent", required: false }],
    );

    // When
    const result = await execute(graph, { run: makeRun({ predecessor: "failed" }, calls) });

    // Then
    expect(calls).toEqual([
      { id: "predecessor", blockedBy: [] },
      { id: "dependent", blockedBy: [] },
    ]);
    expect(result).toEqual({
      _tag: "Settled",
      outcomes: new Map([
        ["predecessor", "failed"],
        ["dependent", "succeeded"],
      ]),
    });
  });

  test("includes only failed required predecessors in declared edge order", async () => {
    // Given
    const calls: RecordedCall[] = [];
    const graph = makeGraph(
      ["target", "one", "two", "three"],
      [
        { predecessor: "two", dependent: "target", required: true },
        { predecessor: "one", dependent: "target", required: false },
        { predecessor: "three", dependent: "target", required: true },
      ],
    );

    // When
    await execute(graph, { run: makeRun({ one: "failed", two: "failed", three: "blocked" }, calls) });

    // Then
    expect(calls.find(({ id }) => id === "target")?.blockedBy).toEqual(["two", "three"]);
  });

  test("applies optionality per edge while running a shared predecessor once", async () => {
    // Given
    const calls: RecordedCall[] = [];
    const graph = makeGraph(
      ["B", "db:healthy", "A"],
      [
        { predecessor: "db:healthy", dependent: "A", required: true },
        { predecessor: "db:healthy", dependent: "B", required: false },
      ],
    );

    // When
    await execute(graph, { run: makeRun({ "db:healthy": "failed" }, calls) });

    // Then
    expect(calls).toEqual([
      { id: "db:healthy", blockedBy: [] },
      { id: "A", blockedBy: ["db:healthy"] },
      { id: "B", blockedBy: [] },
    ]);
  });

  test("runs the default serial schedule in stable topological order", async () => {
    // Given
    const graph = makeGraph(
      ["z", "d", "b", "c", "a"],
      [
        { predecessor: "a", dependent: "c", required: true },
        { predecessor: "b", dependent: "d", required: true },
      ],
    );
    const observed: ReadonlyArray<string>[] = [];

    // When
    for (let iteration = 0; iteration < 20; iteration += 1) {
      const calls: RecordedCall[] = [];
      await execute(graph, { run: makeRun({}, calls) });
      observed.push(calls.map(({ id }) => id));
    }

    // Then
    expect(observed).toEqual(Array.from({ length: 20 }, () => ["a", "b", "z", "c", "d"]));
  });

  test("returns pending cycle edges instead of running or hanging", async () => {
    // Given
    const calls: RecordedCall[] = [];
    const graph = makeGraph(
      ["a", "b"],
      [
        { predecessor: "b", dependent: "a", required: true },
        { predecessor: "a", dependent: "b", required: false },
      ],
    );

    // When
    const result = await execute(graph, { run: makeRun({}, calls) });

    // Then
    expect(result).toEqual({ _tag: "Cycle", edges: ["a -> b", "b -> a"] });
    expect(calls).toEqual([]);
  });

  test("propagates blocked outcomes transitively across required edges", async () => {
    // Given
    const calls: RecordedCall[] = [];
    const graph = makeGraph(
      ["Z", "Y", "X"],
      [
        { predecessor: "X", dependent: "Y", required: true },
        { predecessor: "Y", dependent: "Z", required: true },
      ],
    );
    const run: ScheduleHandlers<string, never, never>["run"] = (node, blockedBy) =>
      Effect.sync(() => {
        calls.push({ id: node.id, blockedBy: [...blockedBy] });
        return node.id === "X" ? "failed" : blockedBy.length > 0 ? "blocked" : "succeeded";
      });

    // When
    const result = await execute(graph, { run });

    // Then
    expect(calls).toEqual([
      { id: "X", blockedBy: [] },
      { id: "Y", blockedBy: ["X"] },
      { id: "Z", blockedBy: ["Y"] },
    ]);
    expect(result).toEqual({
      _tag: "Settled",
      outcomes: new Map([
        ["X", "failed"],
        ["Y", "blocked"],
        ["Z", "blocked"],
      ]),
    });
  });

  test("interns duplicate ids with the first node value winning", async () => {
    // Given
    const values: string[] = [];
    const graph: ScheduleGraph<string> = {
      nodes: [
        { id: "same", value: "first" },
        { id: "same", value: "second" },
      ],
      edges: [],
    };

    // When
    const result = await execute(graph, {
      run: (node) =>
        Effect.sync(() => {
          values.push(node.value);
          return succeededOutcome;
        }),
    });

    // Then
    expect(values).toEqual(["first"]);
    expect(result).toEqual({ _tag: "Settled", outcomes: new Map([["same", "succeeded"]]) });
  });

  test("ignores every edge that names an unknown node id", async () => {
    // Given
    const calls: RecordedCall[] = [];
    const graph = makeGraph(
      ["known"],
      [
        { predecessor: "missing", dependent: "known", required: true },
        { predecessor: "known", dependent: "missing", required: true },
      ],
    );

    // When
    const result = await execute(graph, { run: makeRun({}, calls) });

    // Then
    expect(calls).toEqual([{ id: "known", blockedBy: [] }]);
    expect(result).toEqual({ _tag: "Settled", outcomes: new Map([["known", "succeeded"]]) });
  });

  test("runs one node at a time when concurrency is omitted", async () => {
    // Given
    const recorder = makeConcurrencyRecorder();

    // When
    await execute(makeGraph(["b", "a"]), { run: recorder.run });

    // Then
    expect(recorder.calls).toEqual(["a", "b"]);
    expect(recorder.peak()).toBe(1);
  });

  test("runs independent nodes concurrently when configured", async () => {
    // Given
    const recorder = makeConcurrencyRecorder();

    // When
    await execute(makeGraph(["b", "a"]), { run: recorder.run, concurrency: 2 });

    // Then
    expect(recorder.calls).toEqual(["a", "b"]);
    expect(recorder.peak()).toBe(2);
  });

  test("dispatches a successor before an unrelated slow predecessor-free node finishes", async () => {
    const runDependencySchedule = await loadScheduler();
    const ids = ["b", "c", "a"];
    const held = heldSchedule(ids);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const schedule = runDependencySchedule(makeGraph(ids, [required("a", "b")]), {
          run: held.run,
          concurrency: 2,
        });
        const fiber = yield* Effect.forkChild(schedule);
        yield* within(held.started("a"), "a never started");
        yield* within(held.started("c"), "c never started");
        yield* held.release("a");
        yield* within(held.started("b"), "b waited for unrelated c");
        yield* held.release("b");
        yield* within(held.finished("b"), "b never finished");
        yield* held.release("c");
        return yield* Fiber.join(fiber);
      }),
    );

    if (result._tag !== "Settled") throw new Error("expected a settled schedule");
    expect([...result.outcomes.keys()]).toEqual(["a", "c", "b"]);
  });

  test("newly ready successors share the same bound as an unrelated running node", async () => {
    const runDependencySchedule = await loadScheduler();
    const ids = ["a", "b", "c", "d"];
    const held = heldSchedule(ids);

    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runDependencySchedule(makeGraph(ids, [required("a", "b"), required("a", "d")]), {
            run: held.run,
            concurrency: 2,
          }),
        );
        yield* within(held.started("a"), "a never started");
        yield* within(held.started("c"), "c never started");
        yield* held.release("a");
        const first = yield* within(
          Effect.raceFirst(Effect.as(held.started("b"), "b"), Effect.as(held.started("d"), "d")),
          "neither successor acquired the open slot",
        );
        const next = first === "b" ? "d" : "b";
        yield* held.release(first);
        yield* within(held.started(next), "the second successor never acquired the released slot");
        yield* held.release(next);
        yield* held.release("c");
        yield* Fiber.join(fiber);
      }),
    );
    expect(held.peak()).toBe(2);
  });

  test("reports a failed node's blocked dependent while an unrelated branch is still running", async () => {
    const runDependencySchedule = await loadScheduler();
    const ids = ["a", "b", "c", "d"];
    const held = heldSchedule(ids, { a: "failed" });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runDependencySchedule(makeGraph(ids, [required("a", "b"), required("c", "d")]), {
            run: held.run,
            concurrency: 2,
          }),
        );
        yield* within(held.started("c"), "unrelated c never started");
        yield* held.release("a");
        yield* within(held.started("b"), "reporting b waited for unrelated c");
        yield* held.release("b");
        yield* held.release("c");
        yield* within(held.started("d"), "the unrelated branch did not continue");
        yield* held.release("d");
        return yield* Fiber.join(fiber);
      }),
    );

    expect(held.calls.find(({ id }) => id === "b")?.blockedBy).toEqual(["a"]);
    expect(held.calls.find(({ id }) => id === "d")?.blockedBy).toEqual([]);
    if (result._tag !== "Settled") throw new Error("expected a settled schedule");
    expect([...result.outcomes]).toEqual([
      ["a", "failed"],
      ["c", "succeeded"],
      ["b", "blocked"],
      ["d", "succeeded"],
    ]);
  });

  test("interruption joins active handlers without starting nodes queued for capacity or dependencies", async () => {
    const runDependencySchedule = await loadScheduler();
    const ids = ["a", "b", "c", "d"];
    const held = heldSchedule(ids);

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runDependencySchedule(makeGraph(ids, [required("a", "d")]), {
            run: held.run,
            concurrency: 2,
          }),
        );
        yield* within(held.started("a"), "a never started");
        yield* within(held.started("b"), "b never started");
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );

    expect(Exit.match(exit, { onFailure: Cause.hasInterruptsOnly, onSuccess: () => false })).toBe(true);
    expect(held.calls.map(({ id }) => id)).toEqual(["a", "b"]);
    expect(held.finalized.sort()).toEqual(["a", "b"]);
  });

  test("propagates errors from the run handler", async () => {
    // Given
    const runDependencySchedule = await loadScheduler();
    const schedule = runDependencySchedule(makeGraph(["node"]), { run: () => Effect.fail("run failed") });

    // When
    const error = await Effect.runPromise(Effect.flip(schedule));

    // Then
    expect(error).toBe("run failed");
  });

  test("propagates interruption to a running handler", async () => {
    // Given
    const runDependencySchedule = await loadScheduler();
    const started = await Effect.runPromise(Deferred.make<void>());
    const schedule = runDependencySchedule(makeGraph(["node"]), {
      run: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    });

    // When
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(schedule);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );

    // Then
    expect(Exit.match(exit, { onFailure: Cause.hasInterruptsOnly, onSuccess: () => false })).toBe(true);
  });
});
