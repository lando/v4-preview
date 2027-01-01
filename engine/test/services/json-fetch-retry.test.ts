import { describe, expect, test } from "bun:test";
import { HttpTrustError } from "@lando/sdk/errors";
import { EventService, type LandoEvent, OnlineAcquisition } from "@lando/sdk/services";
import { CurrentTaskDetail } from "@lando/sdk/task-progress";
import { Cause, type Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";

import { httpJsonFetch, httpJsonFetchEffect } from "../../src/services/json-fetch.ts";

const URL_ = "https://registry.example.test/@acme%2fpkg?secret=hidden";
const bunError = (code: string) => Object.assign(new TypeError(`socket ${code}`), { code });

type Step =
  | { readonly kind: "ok"; readonly body?: string }
  | { readonly kind: "status"; readonly status: number; readonly retryAfter?: string; readonly date?: string }
  | { readonly kind: "error"; readonly cause: unknown }
  | { readonly kind: "never"; readonly started: Deferred.Deferred<void> };

const scriptedClient = (steps: ReadonlyArray<Step>) => {
  let calls = 0;
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const step = steps[calls] ?? { kind: "ok" };
      calls += 1;
      switch (step.kind) {
        case "ok":
          return HttpClientResponse.fromWeb(
            request,
            new Response(step.body ?? '{"ok":true}', { status: 200 }),
          );
        case "status":
          return HttpClientResponse.fromWeb(
            request,
            new Response("busy", {
              status: step.status,
              headers: {
                ...(step.retryAfter === undefined ? {} : { "retry-after": step.retryAfter }),
                ...(step.date === undefined ? {} : { date: step.date }),
              },
            }),
          );
        case "error":
          return yield* Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, cause: step.cause }),
            }),
          );
        case "never":
          yield* Deferred.succeed(step.started, undefined);
          return yield* Effect.never;
      }
    }),
  );
  return { layer: Layer.succeed(HttpClient.HttpClient, client), client, calls: () => calls };
};

const capturingEvents = () => {
  const notices: string[] = [];
  const queue = Effect.runSync(Queue.unbounded<string>());
  const service: Context.Service.Shape<typeof EventService> = {
    publish: (event: LandoEvent) => {
      if (event._tag !== "message.info" || typeof event.body !== "string") return Effect.void;
      const body = event.body;
      return Effect.sync(() => void notices.push(body)).pipe(
        Effect.andThen(Queue.offer(queue, body)),
        Effect.asVoid,
      );
    },
    subscribe: () => Stream.empty,
    subscribeQueue: Queue.unbounded<LandoEvent>(),
    waitFor: () => Effect.never,
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  };
  return {
    layer: Layer.succeed(EventService, service),
    notices,
    nextNotice: Queue.take(queue),
  };
};

describe("httpJsonFetch retry and Retry-After", () => {
  test("retries HTTP 429 honoring Retry-After seconds and publishes redacted notice under OnlineAcquisition", async () => {
    const transport = scriptedClient([
      { kind: "status", status: 429, retryAfter: "15" },
      { kind: "ok", body: '{"version":"1.0.0"}' },
    ]);
    const events = capturingEvents();
    let callsBeforeHint = -1;

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(httpJsonFetchEffect(URL_, { redactionTokens: ["hidden"] }));
        yield* events.nextNotice;
        yield* TestClock.adjust("14 seconds");
        callsBeforeHint = transport.calls();
        yield* TestClock.adjust("1 second");
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provideService(OnlineAcquisition, true),
        Effect.provide(Layer.merge(transport.layer, events.layer)),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(callsBeforeHint).toBe(1);
    expect(transport.calls()).toBe(2);
    expect(result.status).toBe(200);
    expect(new TextDecoder().decode(result.bytes)).toBe('{"version":"1.0.0"}');
    expect(events.notices).toEqual([
      "Waiting 15 seconds before retrying metadata request to https://registry.example.test (attempt 2 of 3): the origin returned HTTP 429.",
    ]);
  });

  test("anchors HTTP-date Retry-After to response Date header despite host clock skew", async () => {
    const transport = scriptedClient([
      {
        kind: "status",
        status: 503,
        date: "Thu, 01 Jan 1970 00:05:00 GMT",
        retryAfter: "Thu, 01 Jan 1970 00:05:12 GMT",
      },
      { kind: "ok" },
    ]);
    const events = capturingEvents();
    let callsBeforeHint = -1;

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(httpJsonFetchEffect(URL_));
        yield* events.nextNotice;
        yield* TestClock.adjust("11 seconds");
        callsBeforeHint = transport.calls();
        yield* TestClock.adjust("1 second");
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provideService(OnlineAcquisition, true),
        Effect.provide(Layer.merge(transport.layer, events.layer)),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(callsBeforeHint).toBe(1);
    expect(transport.calls()).toBe(2);
    expect(result.status).toBe(200);
  });

  test("enforces cumulative 60 s Retry-After budget and returns retryAfterMs on immediate stop", async () => {
    const transport = scriptedClient([
      { kind: "status", status: 429, retryAfter: "40" },
      { kind: "status", status: 429, retryAfter: "30" },
      { kind: "ok" },
    ]);
    const events = capturingEvents();

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(httpJsonFetchEffect(URL_));
        yield* events.nextNotice;
        yield* TestClock.adjust("40 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provideService(OnlineAcquisition, true),
        Effect.provide(Layer.merge(transport.layer, events.layer)),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(transport.calls()).toBe(2);
    expect(result.status).toBe(429);
    expect(result.retryAfterMs).toBe(30_000);
    expect(events.notices).toHaveLength(1);
  });

  test("fails fast without sleeping when Retry-After exceeds timeoutMs deadline", async () => {
    const transport = scriptedClient([{ kind: "status", status: 429, retryAfter: "30" }, { kind: "ok" }]);
    const events = capturingEvents();

    const result = await Effect.runPromise(
      httpJsonFetchEffect(URL_, { timeoutMs: 15_000 }).pipe(
        Effect.provideService(OnlineAcquisition, true),
        Effect.provide(Layer.merge(transport.layer, events.layer)),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(transport.calls()).toBe(1);
    expect(result.status).toBe(429);
    expect(result.retryAfterMs).toBe(30_000);
    expect(events.notices).toEqual([]);
  });

  test("fails with TimeoutError when an in-flight request exceeds timeoutMs", async () => {
    const started = Effect.runSync(Deferred.make<void>());
    const transport = scriptedClient([{ kind: "never", started }]);

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(httpJsonFetchEffect(URL_, { timeoutMs: 5_000 }));
        yield* Deferred.await(started);
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.await(fiber);
      }).pipe(
        Effect.provideService(OnlineAcquisition, true),
        Effect.provide(transport.layer),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      expect(Cause.isTimeoutError(error)).toBe(true);
    }
  });

  test("retries transient transport errors, skips permanent errors, and routes notices to CurrentTaskDetail", async () => {
    const details: string[] = [];
    const queue = Effect.runSync(Queue.unbounded<string>());
    const transient = scriptedClient([{ kind: "error", cause: bunError("ECONNRESET") }, { kind: "ok" }]);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(httpJsonFetchEffect(URL_));
        yield* Queue.take(queue);
        yield* TestClock.adjust("1 second");
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provideService(OnlineAcquisition, true),
        Effect.provideService(CurrentTaskDetail, (detail) =>
          Effect.sync(() => void details.push(detail)).pipe(
            Effect.andThen(Queue.offer(queue, detail)),
            Effect.asVoid,
          ),
        ),
        Effect.provide(transient.layer),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(transient.calls()).toBe(2);
    expect(result.status).toBe(200);
    expect(details).toEqual([
      "Retrying metadata request to https://registry.example.test (attempt 2 of 3): the connection was reset (ECONNRESET).",
    ]);

    const permanent = scriptedClient([
      {
        kind: "error",
        cause: new HttpTrustError({
          message: "untrusted",
          urlOrigin: "https://registry.example.test",
          kind: "missing-custom-ca",
          remediation: "Add the CA.",
        }),
      },
      { kind: "ok" },
    ]);
    const exit = await Effect.runPromise(
      Effect.exit(httpJsonFetchEffect(URL_)).pipe(
        Effect.provideService(OnlineAcquisition, true),
        Effect.provide(permanent.layer),
        Effect.provide(TestClock.layer()),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(permanent.calls()).toBe(1);
  });

  test("never retries when OnlineAcquisition is false, while still returning parsed retryAfterMs", async () => {
    const transport = scriptedClient([{ kind: "status", status: 429, retryAfter: "25" }, { kind: "ok" }]);

    const result = await httpJsonFetch(URL_, {}, transport.client);

    expect(transport.calls()).toBe(1);
    expect(result.status).toBe(429);
    expect(result.retryAfterMs).toBe(25_000);
  });

  test("never retries maxBytes overflow even when OnlineAcquisition is true", async () => {
    const transport = scriptedClient([
      { kind: "ok", body: "12345" },
      { kind: "ok", body: "ok" },
    ]);

    const exit = await Effect.runPromise(
      Effect.exit(httpJsonFetchEffect(URL_, { maxBytes: 3 })).pipe(
        Effect.provideService(OnlineAcquisition, true),
        Effect.provide(transport.layer),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(RangeError);
    }
    expect(transport.calls()).toBe(1);
  });
});
