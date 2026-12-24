import { expect, test } from "bun:test";
import { AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { EngineHttpRequest } from "../src/engine-api.ts";
import { stopGraceFromInspect } from "../src/podman/inspect-stop.ts";
import {
  retainShutdownObservations,
  retainedShutdownObservations,
  stopAndRemoveContainer,
  stopContainer,
  stopDeadlineSeconds,
} from "../src/stop-container.ts";

const identity = {
  appId: AppId.make("app"),
  providerId: ProviderId.make("podman"),
  service: ServiceName.make("web"),
  containerId: "owned",
};
const ctx = { providerId: "podman", remediation: "repair-runtime", env: {} };
const running = (stopTimeout?: number) =>
  JSON.stringify({
    State: { Status: "running", Running: true },
    Config: stopTimeout === undefined ? {} : { StopTimeout: stopTimeout },
  });
const exited = (stopTimeout?: number) =>
  JSON.stringify({
    State: { Status: "exited", Running: false, ExitCode: 0 },
    Config: stopTimeout === undefined ? {} : { StopTimeout: stopTimeout },
  });

test.each([
  [{ kind: "finite", seconds: 0 }, 30],
  [{ kind: "finite", seconds: 10 }, 40],
  [{ kind: "finite", seconds: 3600 }, 3630],
  [{ kind: "unknown" }, 40],
  [{ kind: "unread" }, undefined],
  [{ kind: "unlimited" }, undefined],
  // A grace past the largest representable timer is unlimited, never an early-firing deadline.
  [{ kind: "finite", seconds: 2_147_453 }, 2_147_483],
  [{ kind: "finite", seconds: 2_147_454 }, undefined],
  [{ kind: "finite", seconds: 9_223_372_036 }, undefined],
] as const)("stop deadline for %j", (grace, seconds) => {
  expect(stopDeadlineSeconds(grace)).toBe(seconds);
});

test("a restart limit past the largest timer is dropped too, never an early-firing deadline", () => {
  expect(stopDeadlineSeconds({ kind: "finite", seconds: 60 }, "restart")).toBe(120);
  expect(stopDeadlineSeconds({ kind: "finite", seconds: 2_147_423 }, "restart")).toBe(2_147_483);
  expect(stopDeadlineSeconds({ kind: "finite", seconds: 2_147_424 }, "restart")).toBeUndefined();
});

test.each([
  [{ Config: { StopTimeout: 0 } }, { kind: "finite", seconds: 0 }],
  [{ Config: { StopTimeout: 300 } }, { kind: "finite", seconds: 300 }],
  [{ Config: { StopTimeout: -1 } }, { kind: "unlimited" }],
  [{ Config: {} }, { kind: "unknown" }],
  [{ Config: { StopTimeout: 2.5 } }, { kind: "unknown" }],
  [{ Config: { StopTimeout: "10" } }, { kind: "unknown" }],
  [{}, { kind: "unknown" }],
  [undefined, { kind: "unread" }],
] as const)("reads effective stop grace from inspection %j", (inspect, grace) => {
  expect(stopGraceFromInspect(inspect)).toEqual(grace);
});

test("stalled stop transport times out at zero grace plus margin and retains the observation", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const calls: string[] = [];
      const stopping = yield* Deferred.make<void>();
      let stopInterrupted = false;
      const work = stopAndRemoveContainer(identity, {
        ctx,
        api: {
          request: (input: EngineHttpRequest) => {
            calls.push(`${input.method} ${input.path}`);
            if (input.method === "POST")
              return Deferred.succeed(stopping, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    stopInterrupted = true;
                  }),
                ),
              );
            return Effect.succeed({ status: 200, body: running(0) });
          },
        },
      });
      const child = yield* Effect.forkChild(work.pipe(Effect.exit));
      yield* Deferred.await(stopping);
      yield* TestClock.adjust("29 seconds");
      const early = child.pollUnsafe();
      yield* TestClock.adjust("1 second");
      return { early, exit: yield* Fiber.join(child), calls, stopInterrupted };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result.early).toBeUndefined();
  expect(result.stopInterrupted).toBe(true);
  // Pre-stop inspection, the stalled stop, post-timeout inspection; removal is never attempted.
  expect(result.calls).toEqual([
    "GET /containers/owned/json",
    "POST /containers/owned/stop",
    "GET /containers/owned/json",
  ]);
  expect(Exit.isFailure(result.exit)).toBe(true);
  if (Exit.isFailure(result.exit)) {
    const failure = result.exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
    expect(failure).toMatchObject({
      _tag: "ProviderUnavailableError",
      operation: "bringDown.stop",
      remediation: "repair-runtime",
      details: {
        stopDeadlineSeconds: 30,
        shutdownObservations: [{ ...identity, status: "unknown", reason: "not-exited" }],
      },
    });
    // Observations collected by an earlier teardown step survive alongside this one.
    if (failure !== undefined && typeof failure === "object" && "_tag" in failure) {
      const earlier = {
        ...identity,
        service: ServiceName.make("db"),
        status: "exited" as const,
        exitCode: 0,
      };
      const retained = retainShutdownObservations(
        failure as Parameters<typeof retainShutdownObservations>[0],
        [earlier],
      );
      expect(retainedShutdownObservations(retained).map((observation) => observation.service)).toEqual([
        ServiceName.make("db"),
        ServiceName.make("web"),
      ]);
    }
  }
});

test("a stop that times out but left the container exited still removes it", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const calls: string[] = [];
      const work = stopAndRemoveContainer(identity, {
        grace: { kind: "finite", seconds: 5 },
        ctx,
        api: {
          request: (input: EngineHttpRequest) => {
            calls.push(input.method);
            if (input.method === "POST") return Effect.never;
            return Effect.succeed({
              status: input.method === "GET" ? 200 : 204,
              body: input.method === "GET" ? exited(5) : "",
            });
          },
        },
      });
      const child = yield* Effect.forkChild(work);
      yield* TestClock.adjust("35 seconds");
      return { receipt: yield* Fiber.join(child), calls };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result.calls).toEqual(["POST", "GET", "DELETE"]);
  expect(result.receipt).toMatchObject({ changed: true, action: "removed" });
  expect(result.receipt.shutdownObservations).toEqual([{ ...identity, status: "exited", exitCode: 0 }]);
  expect(result.receipt).not.toHaveProperty("stopRequest");
});

test("custom long grace is not truncated by the transport deadline", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const work = stopAndRemoveContainer(identity, {
        ctx,
        api: {
          request: (input: EngineHttpRequest) => {
            if (input.method === "POST")
              return Effect.sleep("600 seconds").pipe(Effect.as({ status: 204, body: "" }));
            if (input.method === "GET") return Effect.succeed({ status: 200, body: exited(3600) });
            return Effect.succeed({ status: 204, body: "" });
          },
        },
      });
      const child = yield* Effect.forkChild(work);
      yield* TestClock.adjust("600 seconds");
      return yield* Fiber.join(child);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result.action).toBe("removed");
  expect(result.stopRequest).toEqual({ elapsedMs: 600_000, gracePeriodSeconds: 3600 });
});

test("unlimited grace gets no client deadline", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      let gets = 0;
      const work = stopAndRemoveContainer(identity, {
        ctx,
        api: {
          request: (input: EngineHttpRequest) => {
            if (input.method === "POST")
              return Effect.sleep("2 hours").pipe(Effect.as({ status: 204, body: "" }));
            if (input.method === "GET") {
              gets += 1;
              return Effect.succeed({ status: 200, body: gets === 1 ? running(-1) : exited() });
            }
            return Effect.succeed({ status: 204, body: "" });
          },
        },
      });
      const child = yield* Effect.forkChild(work);
      yield* TestClock.adjust("1 hour");
      const early = child.pollUnsafe();
      yield* TestClock.adjust("1 hour");
      return { early, receipt: yield* Fiber.join(child) };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result.early).toBeUndefined();
  expect(result.receipt.action).toBe("removed");
});

test("a grace the engine does not report bounds a stalled stop at the default plus margin", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const work = stopAndRemoveContainer(identity, {
        ctx,
        planned: { extensions: { compose: { stop_grace_period: "300s" } } },
        api: {
          request: (input: EngineHttpRequest) =>
            input.method === "POST" ? Effect.never : Effect.succeed({ status: 200, body: running() }),
        },
      });
      const child = yield* Effect.forkChild(work.pipe(Effect.flip));
      yield* TestClock.adjust("39 seconds");
      const early = child.pollUnsafe();
      yield* TestClock.adjust("1 second");
      return { early, failure: yield* Fiber.join(child) };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result.early).toBeUndefined();
  expect(result.failure).toMatchObject({
    _tag: "ProviderUnavailableError",
    operation: "bringDown.stop",
    details: { stopDeadlineSeconds: 40 },
    message: expect.stringContaining("the default stop grace period of 10 seconds"),
  });
});

test("a slow pre-stop inspection still decides the grace", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const work = stopAndRemoveContainer(identity, {
        ctx,
        api: {
          request: (input: EngineHttpRequest) =>
            input.method === "POST"
              ? Effect.never
              : Effect.sleep("4 minutes").pipe(Effect.as({ status: 200, body: running(300) })),
        },
      });
      const child = yield* Effect.forkChild(work.pipe(Effect.flip));
      yield* TestClock.adjust("4 minutes");
      yield* TestClock.adjust("329 seconds");
      const early = child.pollUnsafe();
      yield* TestClock.adjust("1 second");
      // The observation after a missed deadline keeps its own short limit.
      yield* TestClock.adjust("5 seconds");
      return { early, failure: yield* Fiber.join(child) };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result.early).toBeUndefined();
  expect(result.failure).toMatchObject({ details: { stopDeadlineSeconds: 330 } });
  expect(result.failure.message).not.toContain("default");
});

const unreadable = [
  ["HTTP 500", { status: 500, body: "unavailable" }],
  ["an undecodable body", { status: 200, body: "<html>" }],
] as const;

test.each(unreadable)(
  "a pre-stop inspection answering %s falls back to the planned grace",
  async (_, bad) => {
    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        let gets = 0;
        const work = stopContainer(identity, {
          ctx,
          planned: { extensions: { compose: { stop_grace_period: "300s" } } },
          api: {
            request: (input: EngineHttpRequest) => {
              if (input.method === "POST") return Effect.never;
              gets += 1;
              return Effect.succeed(gets === 1 ? bad : { status: 200, body: running() });
            },
          },
        });
        const child = yield* Effect.forkChild(work.pipe(Effect.flip));
        yield* TestClock.adjust("330 seconds");
        return yield* Fiber.join(child);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(failure).toMatchObject({ details: { stopDeadlineSeconds: 330 } });
  },
);

test.each(unreadable)("a pre-stop inspection answering %s sets no limit without a plan", async (_, bad) => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      let gets = 0;
      const work = stopContainer(identity, {
        ctx,
        api: {
          request: (input: EngineHttpRequest) => {
            if (input.method === "POST")
              return Effect.sleep("1 hour").pipe(Effect.as({ status: 204, body: "" }));
            gets += 1;
            return Effect.succeed(gets === 1 ? bad : { status: 200, body: exited() });
          },
        },
      });
      const child = yield* Effect.forkChild(work);
      yield* TestClock.adjust("59 minutes");
      const early = child.pollUnsafe();
      yield* TestClock.adjust("1 minute");
      return { early, receipt: yield* Fiber.join(child) };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result.early).toBeUndefined();
  expect(result.receipt.action).toBe("stopped");
});

test("caller cancellation interrupts the stop transport and attempts no removal", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const calls: string[] = [];
      const stopping = yield* Deferred.make<void>();
      let stopInterrupted = false;
      const work = stopAndRemoveContainer(identity, {
        grace: { kind: "finite", seconds: 3600 },
        ctx,
        api: {
          request: (input: EngineHttpRequest) => {
            calls.push(input.method);
            return Deferred.succeed(stopping, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  stopInterrupted = true;
                }),
              ),
            );
          },
        },
      });
      const child = yield* Effect.forkChild(work);
      yield* Deferred.await(stopping);
      yield* Fiber.interrupt(child);
      const exit = yield* Fiber.await(child);
      return { exit, calls, stopInterrupted };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result.calls).toEqual(["POST"]);
  expect(result.stopInterrupted).toBe(true);
  expect(Exit.isFailure(result.exit)).toBe(true);
  if (Exit.isFailure(result.exit))
    expect(result.exit.cause.reasons.some((r) => r._tag === "Interrupt")).toBe(true);
});

test("stop in interruption cleanup still inspects and sends the stop request", async () => {
  const calls: string[] = [];
  let stopped = false;
  const started = await Effect.runPromise(Deferred.make<void>());
  const fiber = Effect.runFork(
    Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() =>
        stopContainer(identity, {
          ctx,
          api: {
            request: (input: EngineHttpRequest) => {
              calls.push(`${input.method} ${input.path}`);
              if (input.method === "POST") {
                stopped = true;
                return Effect.succeed({ status: 204, body: "" });
              }
              return Effect.succeed({ status: 200, body: stopped ? exited(10) : running(10) });
            },
          },
        }).pipe(Effect.catchCause(() => Effect.void)),
      ),
    ),
  );
  await Effect.runPromise(Deferred.await(started));
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(calls).toEqual([
    "GET /containers/owned/json",
    "POST /containers/owned/stop",
    "GET /containers/owned/json",
  ]);
});

test("a hung inspect after the stop in interruption cleanup still times out", async () => {
  const calls: string[] = [];
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const child = yield* Effect.forkChild(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            stopContainer(identity, {
              ctx,
              api: {
                request: (input: EngineHttpRequest) => {
                  calls.push(`${input.method} ${input.path}`);
                  if (input.method === "POST") return Effect.succeed({ status: 204, body: "" });
                  return calls.length === 1
                    ? Effect.succeed({ status: 200, body: running(10) })
                    : Effect.never;
                },
              },
            }).pipe(Effect.catchCause(() => Effect.void)),
          ),
        ),
      );
      yield* Deferred.await(started);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(child));
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(interrupting);
      return calls;
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result).toEqual([
    "GET /containers/owned/json",
    "POST /containers/owned/stop",
    "GET /containers/owned/json",
  ]);
});

test("a hung stop in interruption cleanup ends at its deadline", async () => {
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const stopping = yield* Deferred.make<void>();
      const stop = yield* Deferred.make<Exit.Exit<unknown, unknown>>();
      const child = yield* Effect.forkChild(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            stopContainer(identity, {
              ctx,
              api: {
                request: (input: EngineHttpRequest) =>
                  input.method === "GET"
                    ? Effect.succeed({ status: 200, body: running(0) })
                    : Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Effect.never)),
              },
            }).pipe(
              Effect.exit,
              Effect.flatMap((result) => Deferred.succeed(stop, result)),
            ),
          ),
        ),
      );
      yield* Deferred.await(started);
      yield* Effect.forkChild(Fiber.interrupt(child));
      yield* Deferred.await(stopping);
      yield* TestClock.adjust("30 seconds");
      return yield* Deferred.await(stop);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(Exit.isFailure(exit) && exit.cause.reasons.map((reason) => reason._tag)).toEqual(["Fail"]);
});
