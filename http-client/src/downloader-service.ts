/**
 * Core download body: cache, offline, stream, verify, and lifecycle events.
 */
import { join } from "node:path";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { mapFailures, mapStreamFailures } from "@lando/sdk/command-result";
import {
  DownloadOfflineError,
  DownloadSizeMismatchError,
  DownloaderUnavailableError,
} from "@lando/sdk/errors";
import type { DownloadRequest, DownloadResult, DownloaderCapabilities } from "@lando/sdk/schema";
import type { DownloaderShape } from "@lando/sdk/services";
import { OnlineAcquisition } from "@lando/sdk/services";
import { CurrentTaskDetail } from "@lando/sdk/task-progress";
import {
  collectVerifiedStream,
  mapVerifiedStreamFailures,
  persistVerifiedStream,
} from "@lando/sdk/verified-stream";
import { Clock, DateTime, Effect, type Exit, Ref, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";

import { tryCacheHit } from "./downloader-cache.ts";
import {
  type DownloadError,
  mapHttpClientError,
  mapVerifiedError,
  statusError,
} from "./downloader-errors.ts";
import { makeDownloadEventBuilders } from "./downloader-event-builders.ts";
import {
  type DownloaderEvents,
  failureDetailFromExitCause,
  noopDownloaderEvents,
} from "./downloader-events.ts";
import { fetchFailure } from "./downloader-failure.ts";
import { runWithTransientRetry } from "./downloader-retry.ts";
import { urlOrigin, validateDestinationFilename, validateSource } from "./downloader-validate.ts";
import { supportsRedirectPolicy } from "./live.ts";
import { RequestPolicy, type RequestPolicyShape } from "./policy.ts";

const CAPABILITIES: DownloaderCapabilities = {
  schemes: ["https", "file"],
  memoryDownload: true,
  cacheAware: true,
  offline: true,
  mirror: false,
};

const HEADER_TIMEOUT = "120 seconds";
const IDLE_TIMEOUT = "60 seconds";

/** Build the fiber-local egress policy for one download request. */
const requestPolicyFor = (request: DownloadRequest, denyRedirects: boolean): RequestPolicyShape => ({
  ...(denyRedirects ? { redirect: "error" } : {}),
  onBehalfOf: "downloader",
  // Own 120s/60s stall deadlines below; plain-client defaults must not preempt them.
  headersTimeoutMs: false,
  bodyIdleTimeoutMs: false,
  ...(request.callerId === undefined ? {} : { callerId: request.callerId }),
  ...(request.redactionTokens === undefined ? {} : { redactionTokens: request.redactionTokens }),
  ...(request.allowFileSource === undefined ? {} : { allowFileSource: request.allowFileSource }),
  ...(request.offline === undefined ? {} : { offline: request.offline }),
});

/**
 * Build a `Downloader` service over a resolved Effect `HttpClient` and event
 * seam. The `events` seam defaults to a no-op so library callers without an
 * `EventService` keep working. Limits belong to this concrete receiver, so a
 * legacy third-party downloader cannot silently discard a request restriction.
 * maxBytes caps each decoded response and cache hit independently of exact size.
 */
export const makeDownloaderService = (
  http: HttpClient.HttpClient,
  events: DownloaderEvents = noopDownloaderEvents,
  { maxBytes, redirect }: { readonly maxBytes?: number; readonly redirect?: "error" } = {},
): DownloaderShape => ({
  id: "core-downloader",
  capabilities: CAPABILITIES,
  download: Effect.fn("Downloader.download")(function* (request: DownloadRequest) {
    const origin = urlOrigin(request.url);
    const tokenRedactor = createStandaloneRedactor("secrets", {
      authoritativeTokens: request.redactionTokens,
    });
    const tokenRedact = tokenRedactor.redactString;
    const redact = (text: string): string => tokenRedact(events.redactText(text));
    const callerId = request.callerId;
    const { expectedSizeBytes } = request;
    const denyRedirects = redirect === "error" || (yield* RequestPolicy).redirect === "error";
    const policy = requestPolicyFor(request, denyRedirects);

    const filename = request.destination.kind === "file" ? request.destination.filename : undefined;
    const source = {
      origin: redact(origin),
      filename: filename === undefined ? undefined : redact(filename),
    };
    const network = !request.url.startsWith("file:");
    const enabled = (yield* OnlineAcquisition) && network;
    const build = makeDownloadEventBuilders({
      origin,
      callerId,
      expectedSizeBytes,
      filename,
      redact,
    });

    const startedAt = yield* Clock.currentTimeMillis;
    const progress = yield* Ref.make(0);
    const attempts = yield* Ref.make(0);

    const tapProgress = <E, R>(body: Stream.Stream<Uint8Array, E, R>) =>
      body.pipe(
        Stream.tap((chunk) =>
          Effect.gen(function* () {
            const total = yield* Ref.updateAndGet(progress, (previous) => previous + chunk.byteLength);
            // An exact size at or below the cap already stops the verified stream before writing.
            if (maxBytes !== undefined && expectedSizeBytes === undefined && total > maxBytes)
              return yield* new DownloadSizeMismatchError({
                message: `Download exceeded the limit of ${maxBytes} bytes.`,
                urlOrigin: source.origin,
                expectedSizeBytes: maxBytes,
                actualSizeBytes: total,
                remediation: "Check the artifact size and the configured download limit.",
              });
            yield* events.publish(build.progress(total, yield* DateTime.now));
          }),
        ),
      );

    const fetchBody = Effect.fnUntraced(function* () {
      // Error mapping is synchronous, so the failure instant is captured in
      // a tap just before mapping: a Retry-After HTTP-date is dated from
      // when the response arrived, not from when the attempt started.
      let failureAt = yield* Clock.currentTimeMillis;
      const stampFailure = Clock.currentTimeMillis.pipe(
        Effect.tap((now) =>
          Effect.sync(() => {
            failureAt = now;
          }),
        ),
        Effect.asVoid,
      );
      const headers = HttpClient.withScope(http)
        .get(
          request.url,
          request.headers === undefined
            ? undefined
            : {
                headers: Object.fromEntries(request.headers.map(({ name, value }) => [name, value])),
              },
        )
        .pipe(
          Effect.provideService(RequestPolicy, policy),
          Effect.tapCause(() => stampFailure),
          mapFailures((error: HttpClientError.HttpClientError) =>
            mapHttpClientError(error, source, tokenRedactor, failureAt),
          ),
        );
      const response = yield* network
        ? headers.pipe(
            Effect.timeoutOrElse({
              duration: HEADER_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  fetchFailure(source, {
                    reason: "timeout",
                    detail: "the server sent no response for 120 seconds",
                  }),
                ),
            }),
          )
        : headers;
      const httpError = statusError(
        response.status,
        source,
        response.headers,
        yield* Clock.currentTimeMillis,
      );
      if (httpError !== undefined) return yield* Effect.fail(httpError);
      const body = response.stream.pipe(
        Stream.tapCause(() => stampFailure),
        mapStreamFailures((error: HttpClientError.HttpClientError) =>
          mapHttpClientError(error, source, tokenRedactor, failureAt),
        ),
      );
      return tapProgress(
        network
          ? body.pipe(
              Stream.timeoutOrElse({
                duration: IDLE_TIMEOUT,
                orElse: () =>
                  Stream.fail(
                    fetchFailure(source, { reason: "timeout", detail: "no data arrived for 60 seconds" }),
                  ),
              }),
            )
          : body,
      );
    });

    const offlineMiss = () =>
      Effect.fail(
        new DownloadOfflineError({
          message: "Offline mode is enabled and the artifact is not present in the verified cache.",
          urlOrigin: origin,
          remediation:
            "Disable offline mode or seed the verified cache for this origin, then retry; connecting alone leaves offline mode enabled.",
        }),
      );

    const retryNotice = Effect.fnUntraced(function* (
      reason: string,
      nextAttempt: number,
      maxAttempts: number,
      waitMs?: number,
    ) {
      const sink = yield* CurrentTaskDetail;
      const timestamp = yield* DateTime.now;
      const notice = build.retryNotice({ reason, nextAttempt, maxAttempts, timestamp, waitMs });
      yield* sink === undefined ? events.publish(notice) : sink(notice.body);
    });

    // One complete attempt: a fresh GET, verification, and atomic write, with
    // its response, temp file, and handle released when the attempt ends.
    const transfer = (destinationPath: string | undefined) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* Ref.set(progress, 0);
          const body = yield* fetchBody();
          if (destinationPath === undefined) {
            const result = yield* collectVerifiedStream({
              body,
              expectedSha256: request.expectedSha256,
              expectedSizeBytes,
            });
            return {
              url: request.url,
              kind: "memory",
              sha256: result.sha256,
              sizeBytes: result.sizeBytes,
              fromCache: false,
            } satisfies DownloadResult;
          }
          const result = yield* persistVerifiedStream({
            body,
            destinationPath,
            expectedSha256: request.expectedSha256,
            expectedSizeBytes,
          });
          return {
            url: request.url,
            kind: "file",
            path: destinationPath,
            sha256: result.sha256,
            sizeBytes: result.sizeBytes,
            fromCache: false,
          } satisfies DownloadResult;
        }),
      ).pipe(mapVerifiedStreamFailures((error) => mapVerifiedError(error, origin)));

    const fetchWithRetry = (destinationPath: string | undefined) =>
      denyRedirects && !supportsRedirectPolicy(http)
        ? Effect.fail(
            new DownloaderUnavailableError({
              message: "The HTTP client cannot guarantee redirect refusal.",
              remediation: "Use the built-in HTTP client for downloads that forbid redirects.",
            }),
          )
        : runWithTransientRetry({
            enabled,
            attempts,
            attempt: transfer(destinationPath),
            onRetry: retryNotice,
          });

    const core = Effect.gen(function* () {
      if (
        maxBytes !== undefined &&
        (!Number.isSafeInteger(maxBytes) ||
          maxBytes < 0 ||
          (expectedSizeBytes !== undefined &&
            (!Number.isSafeInteger(expectedSizeBytes) ||
              expectedSizeBytes < 0 ||
              expectedSizeBytes > maxBytes)))
      )
        return yield* new DownloaderUnavailableError({
          message: "The download size and byte limit must be valid and the size must fit the limit.",
          remediation: "Use a nonnegative safe integer byte limit that accommodates the expected size.",
        });
      const sourceError = validateSource(request);
      if (sourceError !== undefined) return yield* Effect.fail(sourceError);

      if (request.destination.kind === "file") {
        const { directory, filename } = request.destination;
        const destinationError = validateDestinationFilename(filename);
        if (destinationError !== undefined) return yield* Effect.fail(destinationError);
        const destinationPath = join(directory, filename);
        const cached = yield* tryCacheHit(request, destinationPath, maxBytes);
        if (cached !== undefined) return cached;
        if (request.offline === true) return yield* offlineMiss();
        return yield* fetchWithRetry(destinationPath);
      }

      if (request.offline === true) return yield* offlineMiss();
      return yield* fetchWithRetry(undefined);
    });

    const publishPost = Effect.fnUntraced(function* (exit: Exit.Exit<DownloadResult, DownloadError>) {
      const bodyBytes = yield* Ref.get(progress);
      const attemptCount = yield* Ref.get(attempts);
      const endedAt = yield* Clock.currentTimeMillis;
      const durationMs = endedAt - startedAt;
      const timestamp = yield* DateTime.now;
      if (exit._tag === "Success") {
        const value = exit.value;
        yield* events.publish(
          build.post({
            outcome: "success",
            fromCache: value.fromCache,
            bytesDownloaded: value.fromCache ? 0 : value.sizeBytes,
            sha256: value.sha256,
            durationMs,
            failureDetail: undefined,
            attempts: attemptCount,
            timestamp,
          }),
        );
        return;
      }
      yield* events.publish(
        build.post({
          outcome: "failure",
          fromCache: false,
          bytesDownloaded: bodyBytes > 0 ? bodyBytes : undefined,
          sha256: undefined,
          durationMs,
          failureDetail: failureDetailFromExitCause(exit.cause),
          attempts: attemptCount,
          timestamp,
        }),
      );
    });

    // Pre-download publishes uninterruptibly, so once it is out the paired
    // post-download always follows, including on interruption.
    const preTimestamp = yield* DateTime.now;
    return yield* Effect.uninterruptibleMask((restore) =>
      events
        .publish(build.pre(preTimestamp))
        .pipe(Effect.andThen(restore(core).pipe(Effect.onExit(publishPost)))),
    );
  }),
});
