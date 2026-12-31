import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FailureRoleAnnotation,
  failureOutcomeFromCause,
  mergeFailure,
  orDieWithRole,
} from "@lando/sdk/command-result";
import { HttpTrustError, RedirectError } from "@lando/sdk/errors";
import type { DownloadRequest, DownloadResult } from "@lando/sdk/schema";
import { Downloader, EventService, type LandoEvent, OnlineAcquisition } from "@lando/sdk/services";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Queue, Scope, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";

import { layer as DownloaderLayer } from "../src/downloader.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha256Hex = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const payload = bytes("verified artifact contents");
const URL_ = "https://artifacts.test/pkg/artifact.bin";

/** Bun fetch failures are TypeErrors carrying a socket `code`. */
const bunError = (code: string, message = `socket failure ${code}`) =>
  Object.assign(new TypeError(message), { code });

/** Web `Response` rejects nonstandard statuses such as GitHub's 618 that real servers can return. */
const responseWithStatus = (body: string | null, status: number): Response => {
  const response = new Response(body, { status: status >= 200 && status <= 599 ? status : 500 });
  if (response.status !== status) Object.defineProperty(response, "status", { value: status });
  return response;
};

type Step =
  | { readonly kind: "ok" }
  | {
      readonly kind: "status";
      readonly status: number;
      readonly retryAfter?: string;
      readonly date?: string;
      readonly latencySeconds?: number;
      readonly onLatencyStart?: Deferred.Deferred<void>;
    }
  | { readonly kind: "open-error"; readonly cause: unknown }
  | { readonly kind: "body-error"; readonly cause: unknown }
  | {
      readonly kind: "status-error";
      readonly status: number;
      readonly retryAfter?: string;
      readonly date?: string;
      readonly latencySeconds?: number;
      readonly onLatencyStart?: Deferred.Deferred<void>;
    }
  | { readonly kind: "release-defect"; readonly cause: unknown }
  | { readonly kind: "verified-release-defect" }
  | { readonly kind: "annotated-error"; readonly compound: boolean }
  | { readonly kind: "die" };

interface Call {
  readonly tempFilesAtOpen: ReadonlyArray<string>;
  readonly releasedBeforeOpen: number;
}

/** Fake transport that plays one scripted step per GET and records attempt cleanup. */
const scriptedClient = (steps: ReadonlyArray<Step>, dir?: string) => {
  const calls: Call[] = [];
  let released = 0;
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const tempFilesAtOpen =
        dir === undefined
          ? []
          : (yield* Effect.promise(() => readdir(dir))).filter((entry) => entry.includes(".tmp-"));
      calls.push({ tempFilesAtOpen, releasedBeforeOpen: released });
      // Mirror the live client: the response abort finalizer joins the ambient scope.
      const scope = yield* Effect.serviceOption(Scope.Scope);
      if (Option.isSome(scope))
        yield* Scope.addFinalizer(
          scope.value,
          Effect.sync(() => {
            released += 1;
          }),
        );
      const step = steps[calls.length - 1] ?? { kind: "ok" };
      switch (step.kind) {
        case "ok":
          return HttpClientResponse.fromWeb(request, new Response(new Uint8Array(payload)));
        case "status": {
          if (step.latencySeconds !== undefined) {
            if (step.onLatencyStart !== undefined) yield* Deferred.succeed(step.onLatencyStart, undefined);
            yield* Effect.sleep(`${step.latencySeconds} seconds`);
          }
          const response = responseWithStatus("unavailable", step.status);
          if (step.retryAfter !== undefined) response.headers.set("retry-after", step.retryAfter);
          if (step.date !== undefined) response.headers.set("date", step.date);
          return HttpClientResponse.fromWeb(request, response);
        }
        case "open-error":
          return yield* Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, cause: step.cause }),
            }),
          );
        case "body-error": {
          const cause = step.cause;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(payload.slice(0, 4));
              controller.error(cause);
            },
          });
          return HttpClientResponse.fromWeb(request, new Response(body));
        }
        case "status-error":
          if (step.latencySeconds !== undefined) {
            if (step.onLatencyStart !== undefined) yield* Deferred.succeed(step.onLatencyStart, undefined);
            yield* Effect.sleep(`${step.latencySeconds} seconds`);
          }
          // A contributed client that filters statuses reports them as StatusCodeError.
          return yield* Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.StatusCodeError({
                request,
                response: HttpClientResponse.fromWeb(
                  request,
                  new Response("busy", {
                    status: step.status,
                    headers: {
                      ...(step.retryAfter === undefined ? {} : { "retry-after": step.retryAfter }),
                      ...(step.date === undefined ? {} : { date: step.date }),
                    },
                  }),
                ),
              }),
            }),
          );
        case "verified-release-defect":
        case "release-defect":
          if (Option.isSome(scope))
            yield* Scope.addFinalizer(
              scope.value,
              Effect.die("release failed").pipe(orDieWithRole("cleanup")),
            );
          if (step.kind === "verified-release-defect")
            return HttpClientResponse.fromWeb(request, new Response(payload));
          return yield* Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, cause: step.cause }),
            }),
          );
        case "annotated-error": {
          const error = new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: bunError("ECONNRESET") }),
          });
          const cause = mergeFailure(Cause.empty, Cause.fail(error), "cleanup");
          return yield* Effect.failCause(step.compound ? Cause.combine(cause, Cause.interrupt()) : cause);
        }
        case "die":
          return yield* Effect.die("transport bug");
      }
    }),
  );
  return { layer: Layer.succeed(HttpClient.HttpClient, client), calls };
};

const capturingEvents = () => {
  const events: LandoEvent[] = [];
  const retries = Effect.runSync(Queue.unbounded<LandoEvent>());
  const service: Context.Service.Shape<typeof EventService> = {
    publish: (event) =>
      Effect.sync(() => void events.push(event)).pipe(
        Effect.andThen(event._tag === "message.info" ? Queue.offer(retries, event) : Effect.void),
        Effect.asVoid,
      ),
    subscribe: () => Stream.empty,
    subscribeQueue: Queue.unbounded<LandoEvent>(),
    waitFor: () => Effect.never,
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  };
  return {
    layer: Layer.succeed(EventService, service),
    events,
    nextRetry: Queue.take(retries),
    ofTag: (tag: string) => events.filter((event) => event._tag === tag),
  };
};

const fileRequest = (dir: string, extra: Partial<DownloadRequest> = {}): DownloadRequest => ({
  url: URL_,
  destination: { kind: "file", directory: dir, filename: "artifact.bin" },
  expectedSha256: sha256Hex(payload),
  ...extra,
});

type Harness = ReturnType<typeof capturingEvents>;

/** Run one download under TestClock; `drive` advances virtual time between attempts. */
const runDownload = (
  request: DownloadRequest,
  transport: ReturnType<typeof scriptedClient>,
  drive: (fiber: Fiber.Fiber<DownloadResult, unknown>, harness: Harness) => Effect.Effect<void> = () =>
    Effect.void,
  onlineAcquisition = true,
) => {
  const harness = capturingEvents();
  const program = Effect.gen(function* () {
    const downloader = yield* Downloader;
    const fiber = yield* Effect.forkChild(Effect.scoped(downloader.download(request)));
    yield* drive(fiber, harness);
    return yield* Fiber.await(fiber);
  }).pipe(
    Effect.provideService(OnlineAcquisition, onlineAcquisition),
    Effect.provide(DownloaderLayer.pipe(Layer.provide(Layer.merge(transport.layer, harness.layer)))),
    Effect.provide(TestClock.layer()),
  );
  return Effect.runPromise(program).then((exit) => ({ exit, harness }));
};

const failureOf = (exit: Exit.Exit<DownloadResult, unknown>) => {
  if (Exit.isSuccess(exit)) throw new Error("expected the download to fail");
  return Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as
    | {
        readonly _tag: string;
        readonly attempts?: number;
        readonly message: string;
        readonly remediation?: string;
        readonly retryAfterMs?: number;
      }
    | undefined;
};

const withTempDir = async <A>(fn: (dir: string) => Promise<A>): Promise<A> => {
  const dir = await mkdtemp(join(tmpdir(), "lando-dl-retry-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("Downloader transient retry", () => {
  test.each([true, false])(
    "preserves mapped failure roles (mixed interruption and retry enabled: %p)",
    async (compound) => {
      await withTempDir(async (dir) => {
        const transport = scriptedClient([{ kind: "annotated-error", compound }]);
        const { exit } = await runDownload(fileRequest(dir), transport, undefined, compound);

        expect(transport.calls).toHaveLength(1);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(exit.cause.reasons).toHaveLength(compound ? 2 : 1);
          expect(Cause.hasInterrupts(exit.cause)).toBe(compound);
          const failure = exit.cause.reasons.find(Cause.isFailReason);
          expect(failure?.error).toMatchObject({ _tag: "DownloadFetchError", reason: "connection-reset" });
          if (failure !== undefined)
            expect(Context.getOrUndefined(Cause.reasonAnnotations(failure), FailureRoleAnnotation)).toBe(
              "cleanup",
            );
        }
      });
    },
  );
  test("retries an opted-in connection reset after a 1 s backoff and pairs one pre/post event", async () => {
    await withTempDir(async (dir) => {
      // Given: the first GET resets before a response arrives.
      const transport = scriptedClient([
        { kind: "open-error", cause: bunError("ECONNRESET") },
        { kind: "ok" },
      ]);
      // When: virtual time advances to just before, then exactly at, the backoff.
      let getsBeforeBackoff = -1;
      const { exit, harness } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.gen(function* () {
          yield* h.nextRetry;
          yield* TestClock.adjust("999 millis");
          getsBeforeBackoff = transport.calls.length;
          yield* TestClock.adjust("1 millis");
        }),
      );
      // Then
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(getsBeforeBackoff).toBe(1);
      expect(transport.calls.length).toBe(2);
      expect(harness.ofTag("pre-download").length).toBe(1);
      const posts = harness.ofTag("post-download");
      expect(posts.length).toBe(1);
      expect(posts[0]).toMatchObject({ outcome: "success", attempts: 2 });
      expect(harness.ofTag("message.warn")).toEqual([]);
      const notices = harness.ofTag("message.info");
      expect(notices.length).toBe(1);
      expect(notices[0]).toMatchObject({
        body: "Retrying artifact.bin from https://artifacts.test (attempt 2 of 3): the connection was reset (ECONNRESET).",
      });
    });
  });

  test("retries a mid-body reset after releasing the failed attempt's temp file and response", async () => {
    await withTempDir(async (dir) => {
      // Given: a 200 whose body read rejects with ECONNRESET (Effect maps it to DecodeError).
      const transport = scriptedClient(
        [
          {
            kind: "body-error",
            cause: bunError("ECONNRESET", "The socket connection was closed unexpectedly"),
          },
        ],
        dir,
      );
      // When
      const { exit } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.andThen(h.nextRetry, TestClock.adjust("1 second")),
      );
      // Then: the second GET saw no stale temp file and the first response was already released.
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(transport.calls.length).toBe(2);
      expect(transport.calls[1]).toEqual({ tempFilesAtOpen: [], releasedBeforeOpen: 1 });
    });
  });

  test.each([618, 520])("retries HTTP %d then succeeds under OnlineAcquisition", async (status) => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "status", status }]);
      const { exit, harness } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.andThen(h.nextRetry, TestClock.adjust("1 second")),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(transport.calls.length).toBe(2);
      expect(harness.ofTag("message.info")[0]).toMatchObject({
        body: expect.stringContaining(`the origin returned HTTP ${status}`),
      });
    });
  });

  test("retries HTTP 503 then succeeds; a clean opted-in transfer issues exactly one GET", async () => {
    await withTempDir(async (dir) => {
      const flaky = scriptedClient([{ kind: "status", status: 503 }]);
      const retried = await runDownload(fileRequest(dir), flaky, (_fiber, h) =>
        Effect.andThen(h.nextRetry, TestClock.adjust("1 second")),
      );
      expect(Exit.isSuccess(retried.exit)).toBe(true);
      expect(flaky.calls.length).toBe(2);
      expect(retried.harness.ofTag("message.info")[0]).toMatchObject({
        body: expect.stringContaining("the origin returned HTTP 503"),
      });

      const clean = scriptedClient([{ kind: "ok" }]);
      const once = await runDownload(fileRequest(dir, { destination: { kind: "memory" } }), clean);
      expect(Exit.isSuccess(once.exit)).toBe(true);
      expect(clean.calls.length).toBe(1);
      expect(once.harness.ofTag("post-download")[0]).toMatchObject({ attempts: 1 });
    });
  });

  test("never retries a request that did not opt in", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "open-error", cause: bunError("ECONNRESET") }]);
      const { exit, harness } = await runDownload(
        fileRequest(dir),
        transport,
        () => TestClock.adjust("3 seconds"),
        false,
      );
      expect(transport.calls.length).toBe(1);
      expect(failureOf(exit)).toMatchObject({
        _tag: "DownloadFetchError",
        reason: "connection-reset",
        transportCode: "ECONNRESET",
        attempts: 1,
      });
      expect(harness.ofTag("message.info")).toEqual([]);
      expect(harness.ofTag("message.warn")).toEqual([]);
    });
  });

  const permanent: ReadonlyArray<readonly [string, Step, Partial<DownloadRequest>]> = [
    ["HTTP 404", { kind: "status", status: 404 }, {}],
    ["HTTP 501", { kind: "status", status: 501 }, {}],
    ["HTTP 505", { kind: "status", status: 505 }, {}],
    ["HTTP 511", { kind: "status", status: 511 }, {}],
    ["ENOTFOUND", { kind: "open-error", cause: bunError("ENOTFOUND") }, {}],
    ["EPROTO", { kind: "open-error", cause: bunError("EPROTO", "The TLS handshake failed") }, {}],
    ["an uncoded body failure", { kind: "body-error", cause: new Error("decoder exploded") }, {}],
    [
      "a trust failure",
      {
        kind: "open-error",
        cause: new HttpTrustError({
          message: "untrusted",
          urlOrigin: "https://artifacts.test",
          kind: "missing-custom-ca",
          remediation: "Add the issuer CA.",
          cause: bunError("ECONNRESET"),
        }),
      },
      {},
    ],
    [
      "a redirect refusal",
      {
        kind: "open-error",
        cause: new RedirectError({
          message: "remote redirect to private address forbidden",
          urlOrigin: "https://artifacts.test",
          reason: "private",
          targetHost: "mirror.internal",
          remediation: "Add the mirror to outboundRedirects.allowPrivateHosts.",
        }),
      },
      {},
    ],
    ["a checksum mismatch", { kind: "ok" }, { expectedSha256: "0".repeat(64) }],
    [
      "a file:// source",
      { kind: "open-error", cause: bunError("ECONNRESET") },
      { url: "file:///tmp/artifact.bin", allowFileSource: true },
    ],
  ];
  for (const [label, step, extra] of permanent) {
    test(`does not retry ${label}`, async () => {
      await withTempDir(async (dir) => {
        const transport = scriptedClient([step]);
        const { exit, harness } = await runDownload(fileRequest(dir, extra), transport);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(transport.calls.length).toBe(1);
        expect(harness.ofTag("message.info")).toEqual([]);
        expect(harness.ofTag("message.warn")).toEqual([]);
      });
    });
  }

  test("stops after three attempts with the attempt count on the error and event", async () => {
    await withTempDir(async (dir) => {
      const reset = { kind: "open-error", cause: bunError("ECONNRESET") } as const;
      const transport = scriptedClient([reset, reset, reset]);
      const { exit, harness } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.gen(function* () {
          yield* h.nextRetry;
          yield* TestClock.adjust("1 second");
          yield* h.nextRetry;
          yield* TestClock.adjust("2 seconds");
        }),
      );
      expect(transport.calls.length).toBe(3);
      const error = failureOf(exit);
      expect(error).toMatchObject({ _tag: "DownloadFetchError", attempts: 3 });
      expect(error?.message).toBe(
        "Couldn't download artifact.bin from https://artifacts.test: the connection was reset (ECONNRESET). Gave up after 3 attempts.",
      );
      expect(harness.ofTag("message.info")).toHaveLength(2);
      expect(harness.ofTag("message.warn")).toEqual([]);
      expect(harness.ofTag("post-download")).toMatchObject([{ outcome: "failure", attempts: 3 }]);
    });
  });

  test("interruption during backoff stops retrying and still publishes the paired post-download", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "open-error", cause: bunError("ECONNREFUSED") }]);
      const { exit, harness } = await runDownload(fileRequest(dir), transport, (fiber, h) =>
        Effect.andThen(h.nextRetry, Fiber.interrupt(fiber)),
      );
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(transport.calls.length).toBe(1);
      expect(harness.ofTag("pre-download").length).toBe(1);
      expect(harness.ofTag("post-download")).toMatchObject([
        { outcome: "failure", failureDetail: "interrupted", attempts: 1 },
      ]);
    });
  });

  test("retries an opted-in 503 that a status-filtering client reports as StatusCodeError", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "status-error", status: 503 }, { kind: "ok" }]);
      const { exit } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.gen(function* () {
          yield* h.nextRetry;
          yield* TestClock.adjust("1 second");
        }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(transport.calls.length).toBe(2);
    });
  });

  test.each([true, false])(
    "a failed attempt whose release also dies keeps the defect and is not retried (opt-in: %p)",
    async (optIn) => {
      await withTempDir(async (dir) => {
        const transport = scriptedClient([{ kind: "release-defect", cause: bunError("ECONNRESET") }]);
        const { exit, harness } = await runDownload(fileRequest(dir), transport, undefined, optIn);
        expect(transport.calls).toHaveLength(1);
        expect(harness.ofTag("message.info")).toEqual([]);
        expect(harness.ofTag("message.warn")).toEqual([]);
        if (Exit.isSuccess(exit)) throw new Error("Expected transfer failure");
        expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
          kind: "typed",
          error: { _tag: "DownloadFetchError", transportCode: "ECONNRESET" },
          additionalErrors: [{ role: "cleanup", error: "release failed" }],
        });
      });
    },
  );

  test("wraps a verification error even when the response release dies", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "verified-release-defect" }]);
      const { exit, harness } = await runDownload(fileRequest(dir, { expectedSizeBytes: 0 }), transport);
      expect(transport.calls).toHaveLength(1);
      expect(harness.ofTag("message.info")).toEqual([]);
      expect(harness.ofTag("message.warn")).toEqual([]);
      expect(harness.ofTag("post-download")).toMatchObject([
        { outcome: "failure", attempts: 1, failureDetail: "size-mismatch" },
      ]);
      if (Exit.isSuccess(exit)) throw new Error("Expected verification failure");
      expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
        kind: "typed",
        error: { _tag: "DownloadSizeMismatchError" },
        additionalErrors: [{ role: "cleanup", error: "release failed" }],
      });
    });
  });

  test("a transport defect propagates unchanged and is not retried", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "die" }]);
      const { exit } = await runDownload(fileRequest(dir), transport);
      expect(transport.calls.length).toBe(1);
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBe("transport bug");
    });
  });

  test("honors Retry-After seconds on 429 instead of the fixed backoff", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "status", status: 429, retryAfter: "30" }]);
      let getsBeforeHint = -1;
      const { exit, harness } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.gen(function* () {
          yield* h.nextRetry;
          yield* TestClock.adjust("29 seconds");
          getsBeforeHint = transport.calls.length;
          yield* TestClock.adjust("1 second");
        }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(getsBeforeHint).toBe(1);
      expect(transport.calls.length).toBe(2);
      expect(harness.ofTag("message.info")[0]).toMatchObject({
        body: "Waiting 30 seconds before retrying artifact.bin from https://artifacts.test (attempt 2 of 3): the origin returned HTTP 429.",
      });
    });
  });

  test("honors a Retry-After HTTP date on 503", async () => {
    await withTempDir(async (dir) => {
      // TestClock starts at the epoch, so this date is 10 s out.
      const transport = scriptedClient([
        { kind: "status", status: 503, retryAfter: "Thu, 01 Jan 1970 00:00:10 GMT" },
      ]);
      let getsBeforeHint = -1;
      const { exit } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.gen(function* () {
          yield* h.nextRetry;
          yield* TestClock.adjust("9 seconds");
          getsBeforeHint = transport.calls.length;
          yield* TestClock.adjust("1 second");
        }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(getsBeforeHint).toBe(1);
      expect(transport.calls.length).toBe(2);
    });
  });

  test("a Retry-After date in the past still respects the policy floor", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([
        { kind: "status", status: 429, retryAfter: "Wed, 31 Dec 1969 23:59:00 GMT" },
      ]);
      let getsBeforeFloor = -1;
      const { exit } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.gen(function* () {
          yield* h.nextRetry;
          yield* TestClock.adjust("999 millis");
          getsBeforeFloor = transport.calls.length;
          yield* TestClock.adjust("1 millis");
        }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(getsBeforeFloor).toBe(1);
      expect(transport.calls.length).toBe(2);
    });
  });

  test("a Retry-After past the cap fails at once, preserving the requested wait", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "status", status: 429, retryAfter: "3600" }]);
      const { exit, harness } = await runDownload(fileRequest(dir), transport);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(transport.calls.length).toBe(1);
      expect(harness.ofTag("message.info")).toEqual([]);
      const error = failureOf(exit);
      expect(error).toMatchObject({ _tag: "DownloadFetchError", attempts: 1, retryAfterMs: 3_600_000 });
      expect(error?.remediation).toContain("wait 1 hour");
      expect(error?.message).not.toContain("Gave up");
    });
  });

  test("an invalid Retry-After falls back to the fixed policy", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "status", status: 503, retryAfter: "soon" }]);
      const { exit } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.andThen(h.nextRetry, TestClock.adjust("1 second")),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(transport.calls.length).toBe(2);
    });
  });

  test("honors Retry-After from a status-filtering client's StatusCodeError", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([
        { kind: "status-error", status: 503, retryAfter: "5" },
        { kind: "ok" },
      ]);
      let getsBeforeHint = -1;
      const { exit } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.gen(function* () {
          yield* h.nextRetry;
          yield* TestClock.adjust("4 seconds");
          getsBeforeHint = transport.calls.length;
          yield* TestClock.adjust("1 second");
        }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(getsBeforeHint).toBe(1);
      expect(transport.calls.length).toBe(2);
    });
  });

  test("ignores Retry-After on statuses other than 429 and 503", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "status", status: 500, retryAfter: "30" }]);
      const { exit } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.andThen(h.nextRetry, TestClock.adjust("1 second")),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(transport.calls.length).toBe(2);
    });
  });

  test("carries the requested wait on the error even when retries are not opted in", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "status", status: 429, retryAfter: "30" }]);
      const { exit } = await runDownload(fileRequest(dir), transport, undefined, false);
      expect(transport.calls.length).toBe(1);
      const error = failureOf(exit);
      expect(error).toMatchObject({ _tag: "DownloadFetchError", attempts: 1, retryAfterMs: 30_000 });
      expect(error?.remediation).toContain("wait 30 seconds");
    });
  });

  test("honors a Retry-After exactly at the 60 second cap and refuses one past it", async () => {
    await withTempDir(async (dir) => {
      const atCap = scriptedClient([{ kind: "status", status: 429, retryAfter: "60" }]);
      const honored = await runDownload(fileRequest(dir), atCap, (_fiber, h) =>
        Effect.andThen(h.nextRetry, TestClock.adjust("60 seconds")),
      );
      expect(Exit.isSuccess(honored.exit)).toBe(true);
      expect(atCap.calls.length).toBe(2);

      const pastCap = scriptedClient([{ kind: "status", status: 429, retryAfter: "61" }]);
      const refused = await runDownload(fileRequest(dir, { destination: { kind: "memory" } }), pastCap);
      expect(Exit.isFailure(refused.exit)).toBe(true);
      expect(pastCap.calls.length).toBe(1);
      expect(failureOf(refused.exit)).toMatchObject({ attempts: 1, retryAfterMs: 61_000 });
      expect(failureOf(refused.exit)?.remediation).toContain("wait 1 minute 1 second");
      expect(refused.harness.ofTag("post-download")).toMatchObject([
        { outcome: "failure", failureDetail: expect.stringContaining("retry-after-ms=61000") },
      ]);
    });
  });

  test("honors a hint on the second attempt and names the wait when attempts run out", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([
        { kind: "status", status: 503 },
        { kind: "status", status: 429, retryAfter: "10" },
        { kind: "status", status: 429, retryAfter: "10" },
      ]);
      const { exit } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.gen(function* () {
          yield* h.nextRetry;
          yield* TestClock.adjust("1 second");
          yield* h.nextRetry;
          yield* TestClock.adjust("10 seconds");
        }),
      );
      expect(transport.calls.length).toBe(3);
      const error = failureOf(exit);
      expect(error).toMatchObject({ attempts: 3, retryAfterMs: 10_000 });
      expect(error?.message).toContain("Gave up after 3 attempts.");
      expect(error?.remediation).toContain("wait 10 seconds");
    });
  });

  test.each(["status-error", "status"] as const)(
    "dates a Retry-After HTTP date from when the response arrives, not attempt start (%s)",
    async (kind) => {
      await withTempDir(async (dir) => {
        // 10 s of latency, then a date 65 s after the epoch: 55 s remain at
        // receipt, inside the cap, so the hint is honored rather than refused.
        const latencyStarted = Effect.runSync(Deferred.make<void>());
        const transport = scriptedClient([
          {
            kind,
            status: 503,
            retryAfter: "Thu, 01 Jan 1970 00:01:05 GMT",
            latencySeconds: 10,
            onLatencyStart: latencyStarted,
          },
          { kind: "ok" },
        ]);
        let getsBeforeHint = -1;
        const { exit } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
          Effect.gen(function* () {
            yield* Deferred.await(latencyStarted);
            yield* Effect.yieldNow;
            yield* TestClock.adjust("10 seconds");
            yield* h.nextRetry;
            yield* TestClock.adjust("54 seconds");
            getsBeforeHint = transport.calls.length;
            yield* TestClock.adjust("1 second");
          }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(getsBeforeHint).toBe(1);
        expect(transport.calls.length).toBe(2);
      });
    },
  );

  test("rounds fractional-second HTTP-date waits up in human messages while keeping retryAfterMs exact", async () => {
    await withTempDir(async (dir) => {
      // Response arrives at 347 ms with a date 61 s after the epoch: 60,653 ms
      // remain (past the 60 s cap), so the structured field stays exact while
      // the human message rounds up to whole seconds without millisecond noise.
      const transport = scriptedClient([
        { kind: "status", status: 429, retryAfter: "Thu, 01 Jan 1970 00:01:01 GMT" },
      ]);
      const harness = capturingEvents();
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.adjust("347 millis");
          const downloader = yield* Downloader;
          return yield* Effect.exit(Effect.scoped(downloader.download(fileRequest(dir))));
        }).pipe(
          Effect.provideService(OnlineAcquisition, true),
          Effect.provide(DownloaderLayer.pipe(Layer.provide(Layer.merge(transport.layer, harness.layer)))),
          Effect.provide(TestClock.layer()),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(transport.calls.length).toBe(1);
      const error = failureOf(exit);
      expect(error).toMatchObject({ _tag: "DownloadFetchError", attempts: 1, retryAfterMs: 60_653 });
      expect(error?.message).toContain("wait 1 minute 1 second");
      expect(error?.message).not.toContain("millisecond");
      expect(error?.remediation).toContain("wait 1 minute 1 second");
      expect(error?.remediation).not.toContain("millisecond");
    });
  });

  test("saturates absurd Retry-After values and caps human display at more than 30 days", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([
        { kind: "status", status: 429, retryAfter: "999999999999999999999999999999" },
      ]);
      const { exit } = await runDownload(fileRequest(dir), transport);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(transport.calls.length).toBe(1);
      const error = failureOf(exit);
      expect(error).toMatchObject({
        _tag: "DownloadFetchError",
        attempts: 1,
        retryAfterMs: Number.MAX_SAFE_INTEGER,
      });
      expect(error?.remediation).toContain("more than 30 days");
    });
  });

  test("Retry-After: 0 keeps retryAfterMs at 0, respects the policy floor, and omits wait text", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([
        { kind: "status", status: 429, retryAfter: "0" },
        { kind: "status", status: 429, retryAfter: "0" },
        { kind: "status", status: 429, retryAfter: "0" },
      ]);
      const { exit, harness } = await runDownload(fileRequest(dir), transport, (_fiber, h) =>
        Effect.gen(function* () {
          yield* h.nextRetry;
          yield* TestClock.adjust("1 second");
          yield* h.nextRetry;
          yield* TestClock.adjust("2 seconds");
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(transport.calls.length).toBe(3);
      const error = failureOf(exit);
      expect(error).toMatchObject({ _tag: "DownloadFetchError", attempts: 3, retryAfterMs: 0 });
      expect(error?.message).not.toContain("wait 0");
      expect(error?.remediation).toContain("wait a moment");
      expect(harness.ofTag("message.info")[0]).toMatchObject({
        body: "Retrying artifact.bin from https://artifacts.test (attempt 2 of 3): the origin returned HTTP 429.",
      });
    });
  });

  test("interruption during a Retry-After wait stops retrying and publishes interrupted post-download", async () => {
    await withTempDir(async (dir) => {
      const transport = scriptedClient([{ kind: "status", status: 429, retryAfter: "30" }]);
      const { exit, harness } = await runDownload(fileRequest(dir), transport, (fiber, h) =>
        Effect.andThen(h.nextRetry, Fiber.interrupt(fiber)),
      );
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(transport.calls.length).toBe(1);
      expect(harness.ofTag("post-download")).toMatchObject([
        { outcome: "failure", failureDetail: "interrupted", attempts: 1 },
      ]);
    });
  });

  test("anchors an HTTP-date Retry-After to the response Date header despite host clock skew", async () => {
    await withTempDir(async (dir) => {
      // Server says Date = 00:02:00, Retry-After = 00:02:30 (a 30 s wait).
      // Host TestClock is at 00:00:00 (120 s behind): without Date anchoring,
      // delta would look like 150 s and fail fast above the 60 s cap.
      const behind = scriptedClient([
        {
          kind: "status",
          status: 429,
          date: "Thu, 01 Jan 1970 00:02:00 GMT",
          retryAfter: "Thu, 01 Jan 1970 00:02:30 GMT",
        },
        { kind: "ok" },
      ]);
      let getsBeforeHint = -1;
      const behindRes = await runDownload(fileRequest(dir), behind, (_fiber, h) =>
        Effect.gen(function* () {
          yield* h.nextRetry;
          yield* TestClock.adjust("29 seconds");
          getsBeforeHint = behind.calls.length;
          yield* TestClock.adjust("1 second");
        }),
      );
      expect(Exit.isSuccess(behindRes.exit)).toBe(true);
      expect(getsBeforeHint).toBe(1);
      expect(behind.calls.length).toBe(2);

      // Host TestClock is at 00:05:00 (180 s ahead of the server): without Date
      // anchoring, Retry-After would look in the past and retry after 1 s instead of 30 s.
      const ahead = scriptedClient([
        {
          kind: "status",
          status: 503,
          date: "Thu, 01 Jan 1970 00:02:00 GMT",
          retryAfter: "Thu, 01 Jan 1970 00:02:30 GMT",
        },
        { kind: "ok" },
      ]);
      let aheadGetsBeforeHint = -1;
      const aheadHarness = capturingEvents();
      const aheadExit = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.adjust("5 minutes");
          const downloader = yield* Downloader;
          const fiber = yield* Effect.forkChild(
            Effect.scoped(downloader.download(fileRequest(dir, { destination: { kind: "memory" } }))),
          );
          yield* aheadHarness.nextRetry;
          yield* TestClock.adjust("29 seconds");
          aheadGetsBeforeHint = ahead.calls.length;
          yield* TestClock.adjust("1 second");
          return yield* Fiber.await(fiber);
        }).pipe(
          Effect.provideService(OnlineAcquisition, true),
          Effect.provide(DownloaderLayer.pipe(Layer.provide(Layer.merge(ahead.layer, aheadHarness.layer)))),
          Effect.provide(TestClock.layer()),
        ),
      );
      expect(Exit.isSuccess(aheadExit)).toBe(true);
      expect(aheadGetsBeforeHint).toBe(1);
      expect(ahead.calls.length).toBe(2);

      // Malformed Date header falls back to response arrival time.
      const badDate = scriptedClient([
        {
          kind: "status",
          status: 503,
          date: "not-a-date",
          retryAfter: "Thu, 01 Jan 1970 00:00:10 GMT",
        },
        { kind: "ok" },
      ]);
      let badDateGetsBeforeHint = -1;
      const badDateRes = await runDownload(
        fileRequest(dir, { destination: { kind: "memory" } }),
        badDate,
        (_fiber, h) =>
          Effect.gen(function* () {
            yield* h.nextRetry;
            yield* TestClock.adjust("9 seconds");
            badDateGetsBeforeHint = badDate.calls.length;
            yield* TestClock.adjust("1 second");
          }),
      );
      expect(Exit.isSuccess(badDateRes.exit)).toBe(true);
      expect(badDateGetsBeforeHint).toBe(1);
      expect(badDate.calls.length).toBe(2);
    });
  });

  test("caps cumulative Retry-After waits across attempts at 60 seconds without blocking normal backoff", async () => {
    await withTempDir(async (dir) => {
      // 40 s + 20 s = 60 s fits the cumulative cap and succeeds on attempt 3.
      const fits = scriptedClient([
        { kind: "status", status: 429, retryAfter: "40" },
        { kind: "status", status: 429, retryAfter: "20" },
        { kind: "ok" },
      ]);
      const fitsRes = await runDownload(fileRequest(dir), fits, (_fiber, h) =>
        Effect.gen(function* () {
          yield* h.nextRetry;
          yield* TestClock.adjust("40 seconds");
          yield* h.nextRetry;
          yield* TestClock.adjust("20 seconds");
        }),
      );
      expect(Exit.isSuccess(fitsRes.exit)).toBe(true);
      expect(fits.calls.length).toBe(3);

      // 40 s + 30 s = 70 s exceeds the cumulative cap: fails fast on attempt 2.
      const over = scriptedClient([
        { kind: "status", status: 429, retryAfter: "40" },
        { kind: "status", status: 429, retryAfter: "30" },
        { kind: "ok" },
      ]);
      const overRes = await runDownload(
        fileRequest(dir, { destination: { kind: "memory" } }),
        over,
        (_fiber, h) => Effect.andThen(h.nextRetry, TestClock.adjust("40 seconds")),
      );
      expect(Exit.isFailure(overRes.exit)).toBe(true);
      expect(over.calls.length).toBe(2);
      const overError = failureOf(overRes.exit);
      expect(overError).toMatchObject({ _tag: "DownloadFetchError", attempts: 2, retryAfterMs: 30_000 });
      expect(overError?.message).not.toContain("Gave up");
      expect(overError?.remediation).toContain("wait 30 seconds");

      // 60 s + 60 s fails immediately on attempt 2 instead of sleeping 120 s.
      const doubled = scriptedClient([
        { kind: "status", status: 429, retryAfter: "60" },
        { kind: "status", status: 429, retryAfter: "60" },
        { kind: "ok" },
      ]);
      const doubledRes = await runDownload(
        fileRequest(dir, { destination: { kind: "memory" } }),
        doubled,
        (_fiber, h) => Effect.andThen(h.nextRetry, TestClock.adjust("60 seconds")),
      );
      expect(Exit.isFailure(doubledRes.exit)).toBe(true);
      expect(doubled.calls.length).toBe(2);
      expect(failureOf(doubledRes.exit)).toMatchObject({ attempts: 2, retryAfterMs: 60_000 });

      // Spending the 60 s Retry-After budget still allows a subsequent plain 500 to retry on policy backoff.
      const then500 = scriptedClient([
        { kind: "status", status: 429, retryAfter: "60" },
        { kind: "status", status: 500 },
        { kind: "ok" },
      ]);
      const then500Res = await runDownload(
        fileRequest(dir, { destination: { kind: "memory" } }),
        then500,
        (_fiber, h) =>
          Effect.gen(function* () {
            yield* h.nextRetry;
            yield* TestClock.adjust("60 seconds");
            yield* h.nextRetry;
            yield* TestClock.adjust("2 seconds");
          }),
      );
      expect(Exit.isSuccess(then500Res.exit)).toBe(true);
      expect(then500.calls.length).toBe(3);
    });
  });
});
