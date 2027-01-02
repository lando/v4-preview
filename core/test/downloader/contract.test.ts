import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestDownloaderHandle, makeTestDownloader } from "@lando/engine/testing/downloader";
import { layer as DownloaderLayer } from "@lando/http-client/downloader";
import { layerWith as httpClientLayerWith } from "@lando/http-client/live";
import { NetworkTrust, type ResolvedNetworkTrust } from "@lando/http-client/network-trust";

import type { AbsolutePath, DownloadRequest, DownloadResult } from "@lando/sdk/schema";
import {
  Downloader,
  type DownloaderShape,
  EventService,
  type LandoEvent,
  OnlineAcquisition,
} from "@lando/sdk/services";
import { type DownloaderContractHarness, runDownloaderContract } from "@lando/sdk/test";
import { type Context, Effect, Exit, Layer, Queue, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> => Effect.runPromise(effect);

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const withTempDir = async <A>(fn: (dir: string) => Promise<A>): Promise<A> => {
  const dir = await mkdtemp(join(tmpdir(), "lando-dl-contract-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const fsHarnessHooks = (tempDir: string) => ({
  read: (filename: string) =>
    Effect.promise(async () => {
      try {
        return new Uint8Array(await readFile(join(tempDir, filename)));
      } catch {
        return null;
      }
    }),
  listDir: () => Effect.promise(() => readdir(tempDir)),
});

const captureEventService = () => {
  const captured: Array<LandoEvent> = [];
  const retries = Effect.runSync(Queue.unbounded<void>());
  const service: Context.Service.Shape<typeof EventService> = {
    publish: (event) =>
      Effect.sync(() => void captured.push(event)).pipe(
        Effect.andThen(event._tag === "message.info" ? Queue.offer(retries, undefined) : Effect.void),
        Effect.asVoid,
      ),
    subscribe: () => Stream.empty,
    subscribeQueue: Queue.unbounded<LandoEvent>(),
    waitFor: () => Effect.never,
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  };
  return { service, events: () => [...captured], nextRetry: Queue.take(retries) };
};

const testDownloaderFailures = (td: TestDownloaderHandle): DownloaderContractHarness["failures"] => ({
  reset: (url, count) => Effect.sync(() => td.failResets(url, count)),
  status: (url, status, options) => Effect.sync(() => td.serveStatus(url, status, options)),
  nextRetry: td.nextRetry,
});

describe("Downloader contract suite", () => {
  test("TestDownloader (in-memory) satisfies the contract", async () => {
    await withTempDir(async (dir) => {
      const td = await run(makeTestDownloader());
      const hooks = fsHarnessHooks(dir);
      const harness: DownloaderContractHarness = {
        name: "TestDownloader",
        service: td.service,
        tempDir: dir as AbsolutePath,
        serveSource: (url, body) => Effect.sync(() => td.serve(url, body)),
        failures: testDownloaderFailures(td),
        read: hooks.read,
        listDir: hooks.listDir,
        events: () => Effect.sync(() => td.events()),
        egress: {
          streamCallCount: () => Effect.sync(() => td.streamCallCount()),
          bytesStreamed: () => Effect.sync(() => td.bytesStreamed()),
        },
      };

      const result = await run(runDownloaderContract(harness));
      expect(result).toBeUndefined();
    });
  });

  test("Downloader layer (instrumented HttpClient) satisfies the contract and egress fence", async () => {
    await withTempDir(async (dir) => {
      const sources = new Map<string, Uint8Array>();
      const resets = new Map<string, number>();
      const statuses = new Map<
        string,
        { readonly status: number; readonly retryAfter?: string; remaining?: number }
      >();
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
                  cause: "no source",
                  description: "no source",
                }),
              }),
            );
          }
          bytesStreamed += body.length;
          return HttpClientResponse.fromWeb(request, new Response(body, { status: 200 }));
        }),
      );
      const capture = captureEventService();
      const service = await run(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              return yield* Downloader;
            }),
            DownloaderLayer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(HttpClient.HttpClient, http),
                  Layer.succeed(EventService, EventService.of(capture.service)),
                ),
              ),
            ),
          ),
        ),
      );
      const hooks = fsHarnessHooks(dir);
      const harness: DownloaderContractHarness = {
        name: "Downloader.layer",
        service,
        tempDir: dir as AbsolutePath,
        serveSource: (url, body) => Effect.sync(() => void sources.set(url, body)),
        failures: {
          reset: (url, count) => Effect.sync(() => void resets.set(url, count)),
          status: (url, status, options) =>
            Effect.sync(
              () =>
                void statuses.set(url, {
                  status,
                  ...(options?.retryAfter === undefined ? {} : { retryAfter: options.retryAfter }),
                  ...(options?.count === undefined ? {} : { remaining: options.count }),
                }),
            ),
          nextRetry: capture.nextRetry,
        },
        read: hooks.read,
        listDir: hooks.listDir,
        events: () => Effect.sync(() => capture.events()),
        egress: {
          streamCallCount: () => Effect.sync(() => streamCalls),
          bytesStreamed: () => Effect.sync(() => bytesStreamed),
        },
      };

      const result = await run(runDownloaderContract(harness));
      expect(result).toBeUndefined();
    });
  });
});

const expectContractFails = async (
  effect: Effect.Effect<void, unknown>,
  assertionSubstring: string,
): Promise<void> => {
  const exit = await Effect.runPromiseExit(effect);
  expect(Exit.isFailure(exit)).toBe(true);
  expect(JSON.stringify(exit)).toContain(assertionSubstring);
};

describe("Downloader contract rejects weakened contributed downloaders", () => {
  test("a downloader that swallows checksum mismatches fails the contract", async () => {
    await withTempDir(async (dir) => {
      const td = await run(makeTestDownloader());
      const rogue: DownloaderShape = {
        id: "rogue-checksum",
        capabilities: td.service.capabilities,
        download: (request) =>
          td.service.download(request).pipe(
            Effect.catchTag("DownloadChecksumError", () =>
              Effect.succeed({
                url: request.url,
                kind: "memory",
                sha256: "",
                sizeBytes: 0,
                fromCache: false,
              } satisfies DownloadResult),
            ),
          ),
      };
      const hooks = fsHarnessHooks(dir);
      const harness: DownloaderContractHarness = {
        service: rogue,
        tempDir: dir as AbsolutePath,
        serveSource: (url, body) => Effect.sync(() => td.serve(url, body)),
        failures: testDownloaderFailures(td),
        read: hooks.read,
        listDir: hooks.listDir,
        events: () => Effect.sync(() => td.events()),
      };
      await expectContractFails(runDownloaderContract(harness), "checksum mismatch");
    });
  });

  test("a downloader that swallows destination-escape rejection fails the contract", async () => {
    await withTempDir(async (dir) => {
      const td = await run(makeTestDownloader());
      const rogue: DownloaderShape = {
        id: "rogue-path",
        capabilities: td.service.capabilities,
        download: (request) =>
          td.service.download(request).pipe(
            Effect.catchTag("DownloadSourceForbiddenError", (error) =>
              error.reason === "destination-escape"
                ? Effect.succeed({
                    url: request.url,
                    kind: "file",
                    path: join(dir, "leak"),
                    sha256: "",
                    sizeBytes: 0,
                    fromCache: false,
                  } satisfies DownloadResult)
                : Effect.fail(error),
            ),
          ),
      };
      const hooks = fsHarnessHooks(dir);
      const harness: DownloaderContractHarness = {
        service: rogue,
        tempDir: dir as AbsolutePath,
        serveSource: (url, body) => Effect.sync(() => td.serve(url, body)),
        failures: testDownloaderFailures(td),
        read: hooks.read,
        listDir: hooks.listDir,
        events: () => Effect.sync(() => td.events()),
      };
      await expectContractFails(runDownloaderContract(harness), "escaping the directory");
    });
  });

  test("a downloader that never retries transient failures fails the contract", async () => {
    await withTempDir(async (dir) => {
      const td = await run(makeTestDownloader());
      const rogue: DownloaderShape = {
        id: "rogue-no-retry",
        capabilities: td.service.capabilities,
        download: (request) =>
          td.service.download(request).pipe(Effect.provideService(OnlineAcquisition, false)),
      };
      const hooks = fsHarnessHooks(dir);
      const harness: DownloaderContractHarness = {
        service: rogue,
        tempDir: dir as AbsolutePath,
        serveSource: (url, body) => Effect.sync(() => td.serve(url, body)),
        failures: testDownloaderFailures(td),
        read: hooks.read,
        listDir: hooks.listDir,
        events: () => Effect.sync(() => td.events()),
      };
      await expectContractFails(runDownloaderContract(harness), "retries a transient failure");
    });
  });

  test("a downloader that leaks a secret into an event fails the contract", async () => {
    await withTempDir(async (dir) => {
      const td = await run(makeTestDownloader());
      const leaked: Array<LandoEvent> = [];
      const rogue: DownloaderShape = {
        id: "rogue-redaction",
        capabilities: td.service.capabilities,
        download: Effect.fnUntraced(function* (request) {
          if (request.redactionTokens !== undefined && request.redactionTokens.length > 0) {
            leaked.push({
              _tag: "pre-download",
              eventName: "pre-download",
              urlOrigin: request.url,
              leaked: request.redactionTokens[0],
            } as unknown as LandoEvent);
          }
          return yield* td.service.download(request);
        }),
      };
      const hooks = fsHarnessHooks(dir);
      const harness: DownloaderContractHarness = {
        service: rogue,
        tempDir: dir as AbsolutePath,
        serveSource: (url, body) => Effect.sync(() => td.serve(url, body)),
        failures: testDownloaderFailures(td),
        read: hooks.read,
        listDir: hooks.listDir,
        events: () => Effect.sync(() => [...td.events(), ...leaked]),
      };
      await expectContractFails(runDownloaderContract(harness), "never appears in an event");
    });
  });
});

describe("Downloader layer threads network trust through HttpClient", () => {
  const payload = new TextEncoder().encode("trust canary payload");
  const expectedSha256 = sha256Hex(payload);

  const runCanary = async (url: string, trust: ResolvedNetworkTrust): Promise<BunFetchRequestInit> => {
    const captured: BunFetchRequestInit[] = [];
    const captureFetch: typeof fetch = Object.assign(
      (_input: string | URL | Request, init?: BunFetchRequestInit) => {
        captured.push(init ?? {});
        return Promise.resolve(new Response(payload));
      },
      { preconnect: fetch.preconnect },
    );

    const request: DownloadRequest = {
      url,
      destination: { kind: "memory" },
      expectedSha256,
    };
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          const downloader = yield* Downloader;
          return yield* downloader.download(request);
        }),
      ).pipe(
        Effect.provideService(NetworkTrust, NetworkTrust.of(trust)),
        Effect.provide(
          DownloaderLayer.pipe(
            Layer.provide(
              httpClientLayerWith({
                fetch: captureFetch,
                systemCaPems: () => [],
              }),
            ),
          ),
        ),
      ),
    );
    return captured[0] ?? {};
  };

  test("an https download applies the https proxy and configured CA", async () => {
    const init = await runCanary("https://canary.test/x", {
      proxy: { http: "http://proxy.http:8080", https: "http://proxy.https:8443", noProxy: [] },
      caPems: ["-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----"],
      trustHost: true,
    });
    expect(init.proxy).toEqual({ url: "http://proxy.https:8443", respectNoProxy: false });
    expect(init.tls?.ca).toContain("-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----");
  });

  test("a NO_PROXY host bypasses the proxy but keeps the CA", async () => {
    const init = await runCanary("https://canary.test/x", {
      proxy: { http: "http://proxy.http:8080", https: "http://proxy.https:8443", noProxy: ["canary.test"] },
      caPems: ["-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----"],
      trustHost: true,
    });
    expect(init.proxy).toBe(false);
    expect(init.tls?.ca).toContain("-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----");
  });
});
