/** In-memory `Downloader` double: production `makeDownloaderService` over a stub Effect `HttpClient`. */

import { type DownloaderEvents, makeDownloaderService } from "@lando/http-client/downloader";
import { createSecretRedactor } from "@lando/sdk/secrets";
import type { DownloaderShape, LandoEvent } from "@lando/sdk/services";
import { Effect, Queue } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

interface TestDownloaderStatusOptions {
  readonly retryAfter?: string;
  readonly count?: number;
}

export interface TestDownloaderHandle {
  readonly service: DownloaderShape;
  /** Register the bytes a `https://`/`file://` source URL resolves to. */
  readonly serve: (url: string, bytes: Uint8Array) => void;
  readonly failResets: (url: string, count: number) => void;
  readonly serveStatus: (url: string, status: number, options?: TestDownloaderStatusOptions) => void;
  readonly nextRetry: Effect.Effect<void>;
  /** Snapshot the lifecycle events the downloader published. */
  readonly events: () => ReadonlyArray<LandoEvent>;
  /** Number of egress GET calls issued through the in-memory `HttpClient`. */
  readonly streamCallCount: () => number;
  /** Total bytes streamed through the in-memory `HttpClient`. */
  readonly bytesStreamed: () => number;
}

export const makeTestDownloader = Effect.fnUntraced(function* (): Effect.fn.Return<TestDownloaderHandle> {
  const retries = yield* Queue.unbounded<void>();
  const resets = new Map<string, number>();
  const statuses = new Map<
    string,
    { readonly status: number; readonly retryAfter?: string; remaining?: number }
  >();
  const sources = new Map<string, Uint8Array>();
  const captured: Array<LandoEvent> = [];
  let streamCalls = 0;
  let bytesStreamed = 0;

  const http = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      streamCalls += 1;
      const remaining = resets.get(request.url) ?? 0;
      if (remaining > 0) {
        resets.set(request.url, remaining - 1);
        return yield* Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: Object.assign(new TypeError("Connection reset"), { code: "ECONNRESET" }),
            }),
          }),
        );
      }
      const scriptedStatus = statuses.get(request.url);
      if (scriptedStatus !== undefined) {
        if (scriptedStatus.remaining !== undefined) {
          scriptedStatus.remaining -= 1;
          if (scriptedStatus.remaining <= 0) statuses.delete(request.url);
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response("failure", {
            status: scriptedStatus.status,
            ...(scriptedStatus.retryAfter === undefined
              ? {}
              : { headers: { "retry-after": scriptedStatus.retryAfter } }),
          }),
        );
      }
      const body = sources.get(url.href) ?? sources.get(request.url);
      if (body === undefined) {
        return yield* Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: "no source registered",
              description: "no source registered",
            }),
          }),
        );
      }
      bytesStreamed += body.length;
      return HttpClientResponse.fromWeb(request, new Response(body, { status: 200 }));
    }),
  );

  const { redact } = createSecretRedactor([]);
  const events: DownloaderEvents = {
    redactText: redact,
    publish: (event) =>
      Effect.sync(() => void captured.push(event)).pipe(
        Effect.andThen(event._tag === "message.info" ? Queue.offer(retries, undefined) : Effect.void),
        Effect.asVoid,
      ),
  };

  return {
    service: makeDownloaderService(http, events),
    serve: (url, body) => void sources.set(url, body),
    failResets: (url, count) => void resets.set(url, count),
    serveStatus: (url, status, options) =>
      void statuses.set(url, {
        status,
        ...(options?.retryAfter === undefined ? {} : { retryAfter: options.retryAfter }),
        ...(options?.count === undefined ? {} : { remaining: options.count }),
      }),
    nextRetry: Queue.take(retries),
    events: () => [...captured],
    streamCallCount: () => streamCalls,
    bytesStreamed: () => bytesStreamed,
  };
});
