import { describe, expect, test } from "bun:test";
import {
  type ClassifyFn,
  ProbeError,
  ProbeOutcome,
  ProbeResult,
  type ProbeRetryInfo,
  type ProbeSpec,
  ProbeSpec as ProbeSpecSchema,
  ProbeTimeoutError,
  RetryPolicy,
  runProbe,
  runProbeDetailed,
  toSchedule,
} from "@lando/sdk/probe";
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

const drive = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

const spec = (policy: RetryPolicy, classify?: ClassifyFn): ProbeSpec => ({
  id: "test:probe",
  policy,
  ...(classify === undefined ? {} : { classify }),
});

/**
 * Run a probe under TestClock by forking it, advancing virtual time, then
 * joining — all inside one program so the fiber and the clock share a runtime.
 */
const runUnderClock = <A, E>(effect: Effect.Effect<A, E, never>, advance: Duration.Input): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(effect);
      yield* TestClock.adjust(advance);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );

test("a deadline joins the interrupted attempt and surfaces its finalizer defect", async () => {
  const defect = new Error("attempt cleanup failed");
  const exit = await drive(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const attempt = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(Effect.die(defect)),
      );
      const probe = yield* Effect.forkChild(
        runProbeDetailed({ id: "test:probe", policy: { timeout: Duration.millis(100) } }, attempt),
      );
      yield* Deferred.await(entered);
      yield* TestClock.adjust("100 millis");
      return yield* Fiber.await(probe);
    }),
  );
  expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
  if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBe(defect);
});

test("detailed probes discard stale evidence when the final attempt is interrupted by the deadline", async () => {
  let attempts = 0;
  const result = await runUnderClock(
    runProbeDetailed(
      {
        ...spec({ maxAttempts: 3, delay: Duration.millis(10), timeout: Duration.millis(100) }),
        classify: () => "red",
      },
      Effect.suspend(() => (++attempts === 1 ? Effect.succeed({ exit: 17 }) : Effect.never)),
    ),
    "100 millis",
  );
  expect(result.result.attempts).toBe(2);
  expect(result.result.lastError).toBeInstanceOf(ProbeTimeoutError);
  expect(result.last).toBeUndefined();
});

describe("@lando/sdk/probe schemas", () => {
  test("decodes a full RetryPolicy through Schema with durations", () => {
    const decoded = Schema.decodeUnknownSync(RetryPolicy)({
      maxAttempts: 3,
      delay: 100,
      backoff: "exponential",
      factor: 2,
      maxDelay: 5000,
      jitter: false,
      timeout: 10_000,
    });

    expect(decoded.maxAttempts).toBe(3);
    expect(decoded.backoff).toBe("exponential");
  });

  test("ProbeOutcome is the green/yellow/red literal", () => {
    expect(Schema.decodeUnknownSync(ProbeOutcome)("green")).toBe("green");
    expect(Schema.decodeUnknownSync(ProbeOutcome)("yellow")).toBe("yellow");
    expect(Schema.decodeUnknownSync(ProbeOutcome)("red")).toBe("red");
    expect(() => Schema.decodeUnknownSync(ProbeOutcome)("blue")).toThrow();
  });

  test("ProbeResult decodes the verdict envelope", () => {
    const decoded = Schema.decodeUnknownSync(ProbeResult)({
      outcome: "green",
      attempts: 1,
      elapsedMs: 0,
    });

    expect(decoded.outcome).toBe("green");
    expect(decoded.attempts).toBe(1);
  });

  test("ProbeSpec decodes the serializable spec envelope", () => {
    const decoded = Schema.decodeUnknownSync(ProbeSpecSchema)({
      id: "healthcheck:web",
      policy: { maxAttempts: 2, delay: 50 },
    });

    expect(decoded.id).toBe("healthcheck:web");
    expect(decoded.policy.maxAttempts).toBe(2);
  });

  test("ProbeError and ProbeTimeoutError are tagged errors", () => {
    const timeout = new ProbeTimeoutError({ probeId: "p", timeoutMs: 100, attempts: 2 });
    expect(timeout._tag).toBe("ProbeTimeoutError");

    const error = new ProbeError({ probeId: "p", message: "boom", timeout });
    expect(error._tag).toBe("ProbeError");
    expect(error.timeout?._tag).toBe("ProbeTimeoutError");
  });
});

describe("runProbe", () => {
  test("S1 happy path: stops at first green on attempt 1", async () => {
    let calls = 0;
    const attempt = Effect.sync(() => {
      calls += 1;
      return "ok";
    });

    const result = await drive(runProbe(spec({ maxAttempts: 3, delay: Duration.millis(100) }), attempt));

    expect(result.outcome).toBe("green");
    expect(result.attempts).toBe(1);
    expect(result.elapsedMs).toBe(0);
    expect(result.lastError).toBeUndefined();
    expect(calls).toBe(1);
  });

  test("S2 retry/exhaust: exponential backoff, resolves red without failing, verbatim lastError", async () => {
    const boom = { code: "EHOSTDOWN" } as const;
    let calls = 0;
    const attempt = Effect.gen(function* () {
      calls += 1;
      return yield* Effect.fail(boom);
    });

    // delays: 100 (before attempt 2) + 200 (before attempt 3) = 300ms
    const result = await runUnderClock(
      runProbe(
        spec({ maxAttempts: 3, delay: Duration.millis(100), backoff: "exponential", factor: 2 }),
        attempt,
      ),
      "300 millis",
    );

    expect(result.outcome).toBe("red");
    expect(result.attempts).toBe(3);
    expect(result.elapsedMs).toBe(300);
    expect(result.lastError).toBe(boom);
    expect(calls).toBe(3);
  });

  test("S2b fixed backoff: equal inter-attempt delays", async () => {
    let calls = 0;
    const attempt = Effect.gen(function* () {
      calls += 1;
      return yield* Effect.fail(new Error("nope"));
    });

    // fixed 100ms x 2 retries = 200ms
    const result = await runUnderClock(
      runProbe(spec({ maxAttempts: 3, delay: Duration.millis(100), backoff: "fixed" }), attempt),
      "200 millis",
    );

    expect(result.outcome).toBe("red");
    expect(result.attempts).toBe(3);
    expect(result.elapsedMs).toBe(200);
    expect(calls).toBe(3);
  });

  test("S2c maxDelay caps exponential growth", async () => {
    let calls = 0;
    const attempt = Effect.gen(function* () {
      calls += 1;
      return yield* Effect.fail(new Error("nope"));
    });

    // exponential base 100, factor 4, cap 150 => delays 100, 150, 150 across 4 attempts = 400ms
    const result = await runUnderClock(
      runProbe(
        spec({
          maxAttempts: 4,
          delay: Duration.millis(100),
          backoff: "exponential",
          factor: 4,
          maxDelay: Duration.millis(150),
        }),
        attempt,
      ),
      "400 millis",
    );

    expect(result.outcome).toBe("red");
    expect(result.attempts).toBe(4);
    expect(result.elapsedMs).toBe(400);
    expect(calls).toBe(4);
  });

  test("S2d jitter is deterministic under TestClock", async () => {
    let calls = 0;
    const attempt = Effect.gen(function* () {
      calls += 1;
      return yield* Effect.fail(new Error("nope"));
    });

    const result = await runUnderClock(
      runProbe(spec({ maxAttempts: 3, delay: Duration.millis(100), jitter: true }), attempt),
      "84 millis",
    );

    expect(result.outcome).toBe("red");
    expect(result.attempts).toBe(3);
    expect(result.elapsedMs).toBe(84);
    expect(calls).toBe(3);
  });

  test("S3 timeout: overall deadline resolves with last non-green result, does not fail", async () => {
    let calls = 0;
    const attempt = Effect.gen(function* () {
      calls += 1;
      return yield* Effect.fail(new Error(`fail-${calls}`));
    });

    // attempts at t=0,1000,2000; t=3000 advance, deadline 2500 blocks a 4th.
    const result = await runUnderClock(
      runProbe(
        spec({
          maxAttempts: 100,
          delay: Duration.millis(1000),
          backoff: "fixed",
          timeout: Duration.millis(2500),
        }),
        attempt,
      ),
      "3 seconds",
    );

    expect(result.outcome).toBe("red");
    expect(result.attempts).toBe(3);
    expect(result.elapsedMs).toBe(2500);
    expect(calls).toBe(3);
  });

  test("S3b timeout: overall deadline bounds an in-flight attempt", async () => {
    const result = await runUnderClock(
      runProbe(
        spec({ maxAttempts: 1, timeout: Duration.millis(100) }),
        Effect.sleep("1 second").pipe(Effect.as("ok")),
      ),
      "100 millis",
    );

    expect(result.outcome).toBe("red");
    expect(result.attempts).toBe(1);
    expect(result.elapsedMs).toBe(100);
    expect(result.lastError).toBeInstanceOf(ProbeTimeoutError);
  });

  test("S4 yellow: last attempt yellow has no stale lastError from earlier failures", async () => {
    let calls = 0;
    const attempt = Effect.gen(function* () {
      calls += 1;
      if (calls === 1) return yield* Effect.fail({ code: "first-fail" });
      return "degraded";
    });
    const classify: ClassifyFn = {
      success: () => "yellow",
      failure: () => "red",
    };

    const result = await runUnderClock(
      runProbe(spec({ maxAttempts: 2, delay: Duration.millis(50) }, classify), attempt),
      "50 millis",
    );

    expect(result.outcome).toBe("yellow");
    expect(result.attempts).toBe(2);
    expect(result.lastError).toBeUndefined();
    expect(calls).toBe(2);
  });

  test("S4b yellow: classify maps to yellow, retries like red, surfaces yellow distinctly", async () => {
    const classify: ClassifyFn = {
      success: () => "yellow",
      failure: () => "red",
    };
    let calls = 0;
    const attempt = Effect.sync(() => {
      calls += 1;
      return "degraded";
    });

    const result = await runUnderClock(
      runProbe(spec({ maxAttempts: 2, delay: Duration.millis(50) }, classify), attempt),
      "50 millis",
    );

    expect(result.outcome).toBe("yellow");
    expect(result.attempts).toBe(2);
    expect(calls).toBe(2);
  });

  test("S5 edge: green on the second attempt after one red", async () => {
    let calls = 0;
    const attempt = Effect.gen(function* () {
      calls += 1;
      if (calls === 1) return yield* Effect.fail(new Error("first"));
      return "ok";
    });

    const result = await runUnderClock(
      runProbe(spec({ maxAttempts: 5, delay: Duration.millis(100) }), attempt),
      "100 millis",
    );

    expect(result.outcome).toBe("green");
    expect(result.attempts).toBe(2);
    expect(result.elapsedMs).toBe(100);
    expect(result.lastError).toBeUndefined();
    expect(calls).toBe(2);
  });

  test("S6 no-IO: lastError is returned by object identity, never redacted", async () => {
    const secretError = { url: "https://user:hunter2@db.internal/health" };
    const attempt = Effect.fail(secretError);

    const result = await drive(runProbe(spec({ maxAttempts: 1 }), attempt));

    expect(result.outcome).toBe("red");
    expect(result.attempts).toBe(1);
    expect(result.lastError).toBe(secretError);
  });

  test("default policy means one attempt, no retry", async () => {
    let calls = 0;
    const attempt = Effect.gen(function* () {
      calls += 1;
      return yield* Effect.fail(new Error("once"));
    });

    const result = await drive(runProbe(spec({}), attempt));

    expect(result.outcome).toBe("red");
    expect(result.attempts).toBe(1);
    expect(result.elapsedMs).toBe(0);
    expect(calls).toBe(1);
  });

  test("S7 a synchronously completed first attempt wins against a zero deadline", async () => {
    let calls = 0;
    const attempt = Effect.sync(() => {
      calls += 1;
      return "ok";
    });

    const result = await drive(runProbe(spec({ maxAttempts: 3, timeout: Duration.millis(0) }), attempt));

    expect(result.outcome).toBe("green");
    expect(result.attempts).toBe(1);
    expect(calls).toBe(1);
  });

  test("a non-error defect fails the Effect with a ProbeError", async () => {
    const attempt = Effect.die("kaboom");

    const exit = await Effect.runPromiseExit(
      runProbe(spec({ maxAttempts: 1 }), attempt).pipe(Effect.provide(TestClock.layer())),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const failure = exit.cause.reasons.find(Cause.isFailReason)?.error;
      expect(failure).toBeInstanceOf(ProbeError);
    }
  });

  test("interruption-only attempt exit propagates interrupt, not ProbeError", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runProbe(spec({ maxAttempts: 3, delay: Duration.millis(100) }), Effect.never),
        );
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(exit.cause.reasons.find(Cause.isFailReason)?.error).not.toBeInstanceOf(ProbeError);
    }
  });
});

describe("toSchedule", () => {
  test("produces a Schedule capped to maxAttempts - 1 recurrences", () => {
    const schedule = toSchedule({ maxAttempts: 3, delay: Duration.millis(100), backoff: "exponential" });
    expect(schedule).toBeDefined();
  });
});

describe("runProbe requestedDelay", () => {
  test("a requested delay longer than the policy delay wins", async () => {
    let attempts = 0;
    const attempt = Effect.suspend(() =>
      ++attempts === 1 ? Effect.fail({ retryAfterMs: 5_000 }) : Effect.succeed("ok"),
    );
    const result = await runUnderClock(
      runProbe(
        {
          ...spec({ maxAttempts: 3, delay: Duration.millis(100) }),
          requestedDelay: (completed) =>
            Duration.millis((completed.error as { retryAfterMs?: number } | undefined)?.retryAfterMs ?? 0),
        },
        attempt,
      ),
      "5 seconds",
    );
    expect(result.outcome).toBe("green");
    expect(result.attempts).toBe(2);
    expect(result.elapsedMs).toBe(5_000);
  });

  test("the policy delay stays a floor under a shorter or zero requested delay", async () => {
    for (const requestedMs of [0, 10]) {
      let attempts = 0;
      const attempt = Effect.suspend(() => (++attempts === 1 ? Effect.fail("nope") : Effect.succeed("ok")));
      const result = await runUnderClock(
        runProbe(
          {
            ...spec({ maxAttempts: 3, delay: Duration.millis(100) }),
            requestedDelay: () => Duration.millis(requestedMs),
          },
          attempt,
        ),
        "100 millis",
      );
      expect(result.outcome).toBe("green");
      expect(result.elapsedMs).toBe(100);
    }
  });

  test("a requested delay that cannot fit before the deadline ends the run at once", async () => {
    let attempts = 0;
    const attempt = Effect.suspend(() => {
      attempts += 1;
      return Effect.fail("rate limited");
    });
    const result = await drive(
      runProbe(
        {
          ...spec({ maxAttempts: 3, delay: Duration.millis(100), timeout: Duration.millis(1_000) }),
          requestedDelay: () => Duration.seconds(60),
        },
        attempt,
      ),
    );
    expect(result.outcome).toBe("red");
    expect(result.attempts).toBe(1);
    expect(attempts).toBe(1);
    expect(result.elapsedMs).toBe(0);
    expect(result.lastError).toBe("rate limited");
  });

  test("a requested delay from a classified value applies to detailed probes", async () => {
    let attempts = 0;
    const attempt = Effect.suspend(() =>
      Effect.succeed(++attempts === 1 ? { ready: false, waitMs: 2_000 } : { ready: true, waitMs: 0 }),
    );
    const result = await runUnderClock(
      runProbeDetailed(
        {
          id: "test:probe",
          policy: { maxAttempts: 3, delay: Duration.millis(100) },
          classify: (value) => (value.ready ? "green" : "red"),
          requestedDelay: ({ value }) => Duration.millis(value.waitMs),
        },
        attempt,
      ),
      "2 seconds",
    );
    expect(result.result.outcome).toBe("green");
    expect(result.result.elapsedMs).toBe(2_000);
  });

  test("a requested delay may exceed the policy maxDelay cap", async () => {
    let attempts = 0;
    const attempt = Effect.suspend(() => (++attempts === 1 ? Effect.fail("nope") : Effect.succeed("ok")));
    const result = await runUnderClock(
      runProbe(
        {
          ...spec({ maxAttempts: 3, delay: Duration.millis(100), maxDelay: Duration.millis(200) }),
          requestedDelay: () => Duration.seconds(5),
        },
        attempt,
      ),
      "5 seconds",
    );
    expect(result.outcome).toBe("green");
    expect(result.elapsedMs).toBe(5_000);
  });
});

describe("runProbe requestedDelay edges", () => {
  test("non-finite and negative requested delays are ignored", async () => {
    for (const requested of [Duration.infinity, Duration.millis(-50), Duration.millis(Number.NaN)]) {
      let attempts = 0;
      const attempt = Effect.suspend(() => (++attempts === 1 ? Effect.fail("nope") : Effect.succeed("ok")));
      const result = await runUnderClock(
        runProbe(
          { ...spec({ maxAttempts: 3, delay: Duration.millis(100) }), requestedDelay: () => requested },
          attempt,
        ),
        "100 millis",
      );
      expect(result.outcome).toBe("green");
      expect(result.elapsedMs).toBe(100);
    }
  });

  test("a requested delay exactly equal to the remaining budget ends the run at once", async () => {
    const result = await drive(
      runProbe(
        {
          ...spec({ maxAttempts: 3, delay: Duration.millis(100), timeout: Duration.millis(1_000) }),
          requestedDelay: () => Duration.millis(1_000),
        },
        Effect.fail("rate limited"),
      ),
    );
    expect(result.attempts).toBe(1);
    expect(result.elapsedMs).toBe(0);
  });

  test("a requested delay at or below the policy delay still ends at once when it cannot fit the deadline", async () => {
    for (const requestedMs of [800, 1_000]) {
      const result = await drive(
        runProbe(
          {
            ...spec({ maxAttempts: 3, delay: Duration.millis(1_000), timeout: Duration.millis(500) }),
            requestedDelay: () => Duration.millis(requestedMs),
          },
          Effect.fail("rate limited"),
        ),
      );
      expect(result.outcome).toBe("red");
      expect(result.attempts).toBe(1);
      expect(result.elapsedMs).toBe(0);
      expect(result.lastError).toBe("rate limited");
    }
  });
});

describe("runProbe beforeRetry", () => {
  test("reports attempt index, policy delay, and requested delay before each retry sleep", async () => {
    const notices: Array<{ readonly error: unknown; readonly info: ProbeRetryInfo }> = [];
    let attempts = 0;
    const attempt = Effect.suspend(() => {
      attempts += 1;
      if (attempts === 1) return Effect.fail({ code: "slow", retryAfterMs: 5_000 });
      if (attempts === 2) return Effect.fail({ code: "plain" });
      return Effect.succeed("ok");
    });
    const result = await runUnderClock(
      runProbe(
        {
          ...spec({ maxAttempts: 3, delay: Duration.millis(100), backoff: "exponential", factor: 2 }),
          requestedDelay: (completed) => {
            const ms = (completed.error as { retryAfterMs?: number } | undefined)?.retryAfterMs;
            return ms === undefined ? undefined : Duration.millis(ms);
          },
          beforeRetry: (completed, info) =>
            Effect.sync(() => {
              notices.push({ error: completed.error, info });
            }),
        },
        attempt,
      ),
      "5200 millis",
    );
    expect(result.outcome).toBe("green");
    expect(result.attempts).toBe(3);
    expect(notices).toEqual([
      {
        error: { code: "slow", retryAfterMs: 5_000 },
        info: {
          attempt: 1,
          nextAttempt: 2,
          maxAttempts: 3,
          delayMs: 5_000,
          policyDelayMs: 100,
          requestedDelayMs: 5_000,
        },
      },
      {
        error: { code: "plain" },
        info: {
          attempt: 2,
          nextAttempt: 3,
          maxAttempts: 3,
          delayMs: 200,
          policyDelayMs: 200,
        },
      },
    ]);
  });

  test("does not run when a deadline prevents the next attempt from starting", async () => {
    let calls = 0;
    const requestedOverBudget = await drive(
      runProbe(
        {
          ...spec({ maxAttempts: 3, delay: Duration.millis(100), timeout: Duration.millis(500) }),
          requestedDelay: () => Duration.seconds(5),
          beforeRetry: () =>
            Effect.sync(() => {
              calls += 1;
            }),
        },
        Effect.fail("rate limited"),
      ),
    );
    expect(requestedOverBudget.attempts).toBe(1);
    expect(calls).toBe(0);

    const policyOverBudget = await runUnderClock(
      runProbe(
        {
          ...spec({ maxAttempts: 3, delay: Duration.millis(1_000), timeout: Duration.millis(500) }),
          beforeRetry: () =>
            Effect.sync(() => {
              calls += 1;
            }),
        },
        Effect.fail("busy"),
      ),
      "500 millis",
    );
    expect(policyOverBudget.attempts).toBe(1);
    expect(policyOverBudget.elapsedMs).toBe(500);
    expect(calls).toBe(0);
  });

  test("runProbeDetailed passes typed value and info to beforeRetry", async () => {
    const seen: Array<{ readonly tag: string; readonly delayMs: number }> = [];
    let attempts = 0;
    const attempt = Effect.suspend(() =>
      Effect.succeed(
        ++attempts === 1
          ? { ready: false, tag: "warming", waitMs: 300 }
          : { ready: true, tag: "ok", waitMs: 0 },
      ),
    );
    const result = await runUnderClock(
      runProbeDetailed(
        {
          id: "test:detailed-hook",
          policy: { maxAttempts: 3, delay: Duration.millis(100) },
          classify: (value) => (value.ready ? "green" : "red"),
          requestedDelay: ({ value }) => Duration.millis(value.waitMs),
          beforeRetry: ({ value }, info) =>
            Effect.sync(() => {
              seen.push({ tag: value.tag, delayMs: info.delayMs });
            }),
        },
        attempt,
      ),
      "300 millis",
    );
    expect(result.result.outcome).toBe("green");
    expect(seen).toEqual([{ tag: "warming", delayMs: 300 }]);
  });
});
