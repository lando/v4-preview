/**
 * Plain-async bridge from Lando-owned metadata fetches to Effect's HttpClient.
 *
 * Recipe/npm/registry metadata clients are Promise-based and live below the
 * Effect layer, but their outbound HTTP still flows through `@lando/http-client`
 * (proxy/CA/redaction/events). Under `OnlineAcquisition`, transient failures
 * retry up to three attempts via `runProbeDetailed`, honoring `429`/`503`
 * `Retry-After` hints up to the shared cumulative 60 s cap. Non-2xx responses
 * still resolve with `retryAfterMs` so callers apply their own status semantics.
 */

import { failureObservation } from "@lando/http-client/downloader-failure";
import {
  ONLINE_ACQUISITION_MAX_ATTEMPTS,
  fitsRetryAfterBudget,
  formatRetryAfterWait,
  onlineAcquisitionRetryPolicy,
  publishRetryDetail,
  retryAfterMsFor,
  soleFailError,
} from "@lando/http-client/downloader-retry-after";
import { isTransientDownloadFailure, isTransientHttpStatus } from "@lando/http-client/downloader-transient";
import { RequestPolicy, layer as httpClientLayer, supportsRedirectPolicy } from "@lando/http-client/live";
import { type TransportFailure, transportFailure } from "@lando/http-client/transport-failure";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { ProbeTimeoutError, runProbeDetailed } from "@lando/sdk/probe";
import { OnlineAcquisition } from "@lando/sdk/services";
import { Cause, Clock, type Context, Duration, Effect, Exit, Layer, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";

export interface HttpJsonResult {
  readonly status: number;
  readonly bytes: Uint8Array;
  /** Parsed `Retry-After` wait in milliseconds on a `429`/`503` response, when valid. */
  readonly retryAfterMs?: number;
}

export interface HttpJsonOptions {
  readonly redactionTokens?: ReadonlyArray<string>;
  /** Extra request headers (e.g. `accept: application/json`). */
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  /** Redirect mode; defaults to following redirects like the prior fetch calls. */
  readonly redirect?: "follow" | "error" | "manual";
  /** Optional ceiling on the streamed response body, in bytes. */
  readonly maxBytes?: number;
  /**
   * Optional overall deadline across all attempts. The ambient
   * `HttpRequestTimeout` propagates deliberately, so a `timeoutMs` above the
   * 30s headers default would be preempted by that stall deadline.
   */
  readonly timeoutMs?: number;
  /** Abort the in-flight get + body collection or retry wait when aborted. */
  readonly signal?: AbortSignal;
}

const collectBytes = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
};

const readBodyBytes = (
  stream: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>,
  maxBytes: number | undefined,
): Effect.Effect<Uint8Array, HttpClientError.HttpClientError | RangeError> =>
  Effect.gen(function* () {
    if (maxBytes === undefined) {
      const chunks = yield* Stream.runCollect(stream);
      return collectBytes(Array.from(chunks));
    }
    // An owned buffer bounds retention even for tiny views of large backing allocations.
    let bytes = new Uint8Array(0);
    let used = 0;
    yield* Stream.runForEach(stream, (chunk) => {
      if (chunk.byteLength > maxBytes - used)
        return Effect.fail(new RangeError(`HTTP response body exceeds the ${maxBytes}-byte limit`));
      const next = used + chunk.byteLength;
      if (next > bytes.length) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(4096, next, bytes.length * 2)));
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(chunk, used);
      used = next;
      return Effect.void;
    });
    return bytes.subarray(0, used);
  });

const headersRecord = (headers: HttpJsonOptions["headers"]): Record<string, string> | undefined =>
  headers === undefined || headers.length === 0
    ? undefined
    : Object.fromEntries(headers.map(({ name, value }) => [name, value]));

interface RetryObservation {
  readonly reason: TransportFailure["reason"] | "http-status";
  readonly transportCode?: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
}

type AttemptError = HttpClientError.HttpClientError | RangeError;

type AttemptOutcome =
  | { readonly kind: "ok"; readonly result: HttpJsonResult }
  | { readonly kind: "fail"; readonly cause: Cause.Cause<AttemptError> }
  | {
      readonly kind: "retry";
      readonly result?: HttpJsonResult;
      readonly cause?: Cause.Cause<AttemptError>;
      readonly observation: RetryObservation;
    };

const retryObservationForError = (
  error: HttpClientError.HttpClientError,
  failedAt: number,
  spentMs: number,
): RetryObservation | undefined => {
  if (error.reason._tag === "StatusCodeError") {
    const { status, headers } = error.reason.response;
    const retryAfterMs = retryAfterMsFor(status, headers, failedAt);
    return isTransientHttpStatus(status) && fitsRetryAfterBudget(retryAfterMs, spentMs)
      ? { reason: "http-status", status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }
      : undefined;
  }
  const classified = transportFailure("cause" in error.reason ? error.reason.cause : undefined);
  return isTransientDownloadFailure({ reason: classified.reason })
    ? {
        reason: classified.reason,
        ...(classified.transportCode === undefined ? {} : { transportCode: classified.transportCode }),
      }
    : undefined;
};

/** Effectful metadata fetch sharing `Downloader`'s `OnlineAcquisition` retry and `Retry-After` contract. */
export const httpJsonFetchEffect = Effect.fn("HttpClient.jsonFetch")(function* (
  url: string,
  options: HttpJsonOptions = {},
): Effect.fn.Return<
  HttpJsonResult,
  HttpClientError.HttpClientError | Cause.TimeoutError | RangeError | Error,
  HttpClient.HttpClient
> {
  const { maxBytes } = options;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    return yield* Effect.fail(new RangeError("maxBytes must be a nonnegative safe integer"));
  }
  const redirect = (yield* RequestPolicy).redirect === "error" ? "error" : (options.redirect ?? "follow");
  const rawClient = yield* HttpClient.HttpClient;
  if (redirect === "error" && !supportsRedirectPolicy(rawClient)) {
    return yield* Effect.fail(new Error("HTTP client does not support the required no-redirect policy"));
  }
  const client = HttpClient.withScope(rawClient);
  const online = yield* OnlineAcquisition;
  const headers = headersRecord(options.headers);
  const maxAttempts = online ? ONLINE_ACQUISITION_MAX_ATTEMPTS : 1;
  const tokenRedactor = createStandaloneRedactor("secrets", {
    authoritativeTokens: options.redactionTokens,
  });
  const origin = tokenRedactor.redactString(URL.parse(url)?.origin ?? "the origin");
  let attempt = 0;
  let retryAfterSpentMs = 0;

  const once: Effect.Effect<AttemptOutcome> = Effect.gen(function* () {
    attempt += 1;
    let failedAt = yield* Clock.currentTimeMillis;
    const exit = yield* Effect.exit(
      Effect.scoped(
        Effect.gen(function* () {
          const response = yield* client.get(url, headers === undefined ? undefined : { headers }).pipe(
            Effect.provideService(RequestPolicy, {
              redirect,
              ...(options.redactionTokens === undefined ? {} : { redactionTokens: options.redactionTokens }),
            }),
            Effect.tapCause(() =>
              Effect.map(Clock.currentTimeMillis, (now) => {
                failedAt = now;
              }),
            ),
          );
          const retryAfterMs = retryAfterMsFor(
            response.status,
            response.headers,
            yield* Clock.currentTimeMillis,
          );
          const extra = retryAfterMs === undefined ? {} : { retryAfterMs };
          if (
            online &&
            attempt < maxAttempts &&
            isTransientHttpStatus(response.status) &&
            fitsRetryAfterBudget(retryAfterMs, retryAfterSpentMs)
          ) {
            return {
              kind: "retry",
              result: { status: response.status, bytes: new Uint8Array(), ...extra },
              observation: { reason: "http-status", status: response.status, ...extra },
            } satisfies AttemptOutcome;
          }
          const bytes = yield* readBodyBytes(response.stream, maxBytes);
          return {
            kind: "ok",
            result: { status: response.status, bytes, ...extra },
          } satisfies AttemptOutcome;
        }),
      ),
    );
    if (Exit.isSuccess(exit)) return exit.value;
    const error = soleFailError(exit);
    const observation =
      error !== undefined &&
      HttpClientError.isHttpClientError(error) &&
      online &&
      attempt < maxAttempts
        ? retryObservationForError(error, failedAt, retryAfterSpentMs)
        : undefined;
    return observation === undefined
      ? { kind: "fail", cause: exit.cause }
      : { kind: "retry", cause: exit.cause, observation };
  });

  const probe = yield* runProbeDetailed(
    {
      id: "http-json-fetch",
      policy: onlineAcquisitionRetryPolicy(online, options.timeoutMs),
      classify: (value) => (value.kind === "retry" ? "red" : "green"),
      requestedDelay: ({ value }) =>
        value.kind === "retry" && value.observation.retryAfterMs !== undefined
          ? Duration.millis(value.observation.retryAfterMs)
          : undefined,
      beforeRetry: ({ value }, info) => {
        if (value.kind !== "retry") return Effect.void;
        const retryAfterMs = value.observation.retryAfterMs;
        if (retryAfterMs !== undefined && retryAfterMs > 0) retryAfterSpentMs += retryAfterMs;
        const waitMs = info.delayMs > info.policyDelayMs ? info.delayMs : undefined;
        const reason = failureObservation(value.observation, { includeRetryAfter: waitMs === undefined });
        const body = tokenRedactor.redactString(
          waitMs === undefined
            ? `Retrying metadata request to ${origin} (attempt ${info.nextAttempt} of ${info.maxAttempts}): ${reason}.`
            : `Waiting ${formatRetryAfterWait(waitMs)} before retrying metadata request to ${origin} (attempt ${info.nextAttempt} of ${info.maxAttempts}): ${reason}.`,
        );
        return publishRetryDetail(body);
      },
    },
    once,
  );

  if (probe.result.lastError instanceof ProbeTimeoutError)
    return yield* Effect.fail(new Cause.TimeoutError());
  const outcome = probe.last?.value;
  if (outcome === undefined) return yield* Effect.die("internal: no metadata fetch attempt ran");
  if (outcome.kind === "ok") return outcome.result;
  if (outcome.kind === "retry" && outcome.result !== undefined) return outcome.result;
  return yield* Effect.failCause(outcome.cause ?? Cause.die("internal: missing metadata fetch failure"));
});

/**
 * Fetch a URL through the Lando HttpClient layer and return its status plus body bytes.
 *
 * Throws when the request fails to connect (the rejected Effect cause). Non-2xx
 * responses still resolve so callers keep their own status handling.
 */
export const httpJsonFetch = async (
  url: string,
  options: HttpJsonOptions = {},
  client?: HttpClient.HttpClient,
  requestContext?: Context.Context<never>,
): Promise<HttpJsonResult> => {
  options.signal?.throwIfAborted();
  const { maxBytes } = options;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw new RangeError("maxBytes must be a nonnegative safe integer");
  }
  return Effect.runPromise(
    httpJsonFetchEffect(url, options).pipe(
      Effect.provide(client === undefined ? httpClientLayer : Layer.succeed(HttpClient.HttpClient, client)),
      (effect) => (requestContext === undefined ? effect : effect.pipe(Effect.provide(requestContext))),
    ),
    options.signal === undefined ? undefined : { signal: options.signal },
  );
};
