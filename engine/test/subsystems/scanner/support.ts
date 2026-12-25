import { expect } from "bun:test";
import { RequestPolicy } from "@lando/http-client/live";
import { RedactionService, type RedactionServiceShape, makeRedactionService } from "@lando/redaction/service";
import {
  AppId,
  type EndpointRef,
  type PublishedEndpoint,
  type ServiceConnection,
  type ServiceName,
} from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { Cause, Clock, Duration, Effect, Exit, Fiber, Layer, Option } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";

export const drive = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

export const driveExit = <A, E>(effect: Effect.Effect<A, E, never>): Promise<Exit.Exit<A, E>> =>
  Effect.runPromiseExit(effect.pipe(Effect.provide(TestClock.layer())));

type TimedExit<A, E> = { readonly exit: Exit.Exit<A, E>; readonly elapsedMs: number };

export const runExitUnderClock = <A, E>(
  effect: Effect.Effect<A, E, never>,
  advance: Duration.Input,
): Promise<TimedExit<A, E>> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const measured = Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const exit = yield* Effect.exit(effect);
        return { exit, elapsedMs: (yield* Clock.currentTimeMillis) - started };
      });
      const fiber = yield* Effect.forkChild(measured);
      yield* TestClock.adjust(advance);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );

export const successOf = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isSuccess(exit)) return exit.value;
  expect(Exit.isSuccess(exit)).toBe(true);
  throw new Error("expected success");
};

export const failureOf = <A, E>(exit: Exit.Exit<A, E>): E => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("expected failure");
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isSome(failure)) return failure.value;
  throw new Error("expected typed failure");
};

export const appId = AppId.make("myapp");

export const publishedEndpoint = (
  service: ServiceName,
  protocol: PublishedEndpoint["protocol"],
  port: number,
): Extract<ServiceConnection, { readonly source: "publication"; readonly binding: "assigned" }> & {
  readonly service: ServiceName;
} => ({
  scope: "host",
  source: "publication",
  binding: "assigned",
  state: "active",
  host: "localhost",
  endpoint: { port, transport: protocol === "udp" ? "udp" : "tcp", names: [], primary: false },
  url: `${protocol}://localhost:${port}`,
  alternateUrls: [],
  service,
  protocol,
  port,
});

/** The complete URLs a caller hands the scanner for these publications, each with its endpoint ref. */
export const urlsOf = (
  endpoints: readonly ReturnType<typeof publishedEndpoint>[],
  path = "/",
): ReadonlyArray<{ readonly service: ServiceName; readonly url: string; readonly endpoint: EndpointRef }> =>
  endpoints.map(({ service, url, endpoint }) => ({ service, url: `${url}${path}`, endpoint }));

export type ScriptedRequestResult =
  | { readonly kind: "status"; readonly status: number; readonly headers?: Readonly<Record<string, string>> }
  | { readonly kind: "failure"; readonly message: string; readonly cause?: unknown }
  | { readonly kind: "sleep"; readonly duration: Duration.Input; readonly status: number };

export const httpStatus = (
  status: number,
  headers?: Readonly<Record<string, string>>,
): ScriptedRequestResult => ({ kind: "status", status, ...(headers === undefined ? {} : { headers }) });

export const httpFailure = (cause: string | Error): ScriptedRequestResult =>
  typeof cause === "string"
    ? { kind: "failure", message: cause }
    : { kind: "failure", message: cause.message, cause };

export const httpSleep = (duration: Duration.Input, status: number): ScriptedRequestResult => ({
  kind: "sleep",
  duration,
  status,
});

export interface FakeHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly redirect?: "follow" | "manual" | "error";
  readonly callerId?: string;
  readonly direct?: boolean;
}

export interface FakeHttp {
  readonly requests: FakeHttpRequest[];
  readonly http: HttpClient.HttpClient;
}

export const requestSequence = (
  results: readonly [ScriptedRequestResult, ...ScriptedRequestResult[]],
): FakeHttp => {
  let attempt = 0;
  const requests: FakeHttpRequest[] = [];
  const http = HttpClient.make((request, url, _signal, fiber) => {
    const policy = fiber.getRef(RequestPolicy);
    requests.push({
      url: url.href,
      method: request.method,
      ...(policy.redirect === undefined ? {} : { redirect: policy.redirect }),
      ...(policy.callerId === undefined ? {} : { callerId: policy.callerId }),
      ...(policy.direct === undefined ? {} : { direct: policy.direct }),
    });
    const scripted = results[Math.min(attempt, results.length - 1)] ?? results[0];
    attempt += 1;
    switch (scripted.kind) {
      case "status":
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(null, {
              status: scripted.status,
              ...(scripted.headers === undefined ? {} : { headers: scripted.headers }),
            }),
          ),
        );
      case "failure":
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: scripted.cause ?? scripted.message,
              description: scripted.message,
            }),
          }),
        );
      case "sleep":
        return Effect.sleep(Duration.fromInputUnsafe(scripted.duration)).pipe(
          Effect.as(HttpClientResponse.fromWeb(request, new Response(null, { status: scripted.status }))),
        );
    }
  });
  return { requests, http };
};

export const asHttpClient = (fake: FakeHttp): HttpClient.HttpClient => fake.http;

export const secret = "s3cr3t-token";
export const marker = "[REDACTED]";

const fakeRedactString = (text: string): string => text.replaceAll(secret, marker);

const fakeRedactValue = (value: unknown): unknown => {
  if (typeof value === "string") return fakeRedactString(value);
  if (Array.isArray(value)) return value.map(fakeRedactValue);
  if (value instanceof Error) return { name: value.name, message: fakeRedactString(value.message) };
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fakeRedactValue(item)]));
  }
  return value;
};

const fakeRedactor: Redactor = {
  redactString: fakeRedactString,
  redactPrefix: (text) => ({ text: fakeRedactString(text), open: undefined }),
  redactValue: fakeRedactValue,
};

const fakeRedactionService = {
  ...makeRedactionService(),
  forProfile: () => Effect.succeed(fakeRedactor),
  payloadValues: () => Effect.succeed(() => ({ substring: [secret], wholeToken: [] })),
} satisfies RedactionServiceShape;

export const withFakeRedaction = <A, E>(effect: Effect.Effect<A, E, never>): Effect.Effect<A, E, never> =>
  effect.pipe(Effect.provide(Layer.succeed(RedactionService, fakeRedactionService)));
