import { Cause, Duration, Effect, type Exit, Option, Stream } from "effect";
import type * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

/**
 * Body stall bound for one response. `makeError` builds the failure (and
 * aborts the underlying fetch) when the bound fires. The stream bound is an
 * idle deadline reset by each chunk; buffered accessors (`text`, `json`, …)
 * read the whole body, so the same duration bounds the complete read.
 */
export interface BodyStallTimeout {
  readonly timeoutMs: number;
  /** `buffered` marks a whole-body read, whose bound is a total, not an idle gap. */
  readonly makeError: (buffered: boolean) => HttpClientError.HttpClientError;
}

export const observeResponse = (
  response: HttpClientResponse.HttpClientResponse,
  complete: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>,
  bodyStall?: BodyStallTimeout,
): HttpClientResponse.HttpClientResponse => {
  const boundStream = (
    stream: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>,
  ): Stream.Stream<Uint8Array, HttpClientError.HttpClientError> =>
    bodyStall === undefined
      ? stream
      : stream.pipe(
          Stream.timeoutOrElse({
            duration: Duration.millis(bodyStall.timeoutMs),
            orElse: () => Stream.fail(bodyStall.makeError(false)),
          }),
        );
  const boundRead = <A>(
    read: Effect.Effect<A, HttpClientError.HttpClientError>,
  ): Effect.Effect<A, HttpClientError.HttpClientError> =>
    bodyStall === undefined
      ? read
      : read.pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(bodyStall.timeoutMs),
            orElse: () => Effect.fail(bodyStall.makeError(true)),
          }),
        );
  return new Proxy(response, {
    get(target, key) {
      switch (key) {
        case "stream":
          return Stream.onExit(boundStream(target.stream), complete);
        case "text":
          return Effect.onExit(boundRead(target.text), complete);
        case "json":
          return Effect.onExit(boundRead(target.json), complete);
        case "arrayBuffer":
          return Effect.onExit(boundRead(target.arrayBuffer), complete);
        case "formData":
          return Effect.onExit(boundRead(target.formData), complete);
        case "urlParamsBody":
          return Effect.onExit(boundRead(target.urlParamsBody), complete);
        default:
          return Reflect.get(target, key, target);
      }
    },
  });
};

export const failureDetail = (exit: Exit.Failure<unknown, unknown>): string => {
  if (Cause.hasInterruptsOnly(exit.cause)) return "body-read-interrupted";
  const error = Cause.findErrorOption(exit.cause);
  return Option.isSome(error) && error.value instanceof Error ? error.value.message : "body-read-failed";
};
