import { createHash } from "node:crypto";
import { Effect, Fiber, Result } from "effect";
import { mapFailures } from "../command-result/failure.ts";

import type { AbsolutePath, DownloadResult } from "../schema/index.ts";
import type { DownloaderShape, LandoEvent } from "../services/index.ts";
import { ContractFailure } from "./_shared.ts";
import { runDownloaderRetryContract } from "./downloader-retry-contract.ts";

const downloaderContractFailure = (assertion: string, details?: unknown): ContractFailure =>
  new ContractFailure({ message: `Downloader contract failed: ${assertion}`, assertion, details });

const requireDownloaderContract = (condition: boolean, assertion: string, details?: unknown) =>
  condition ? Effect.void : Effect.fail(downloaderContractFailure(assertion, details));

const sha256HexDigest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const downloaderErrorLeft = (value: unknown): { readonly _tag?: string; readonly reason?: string } =>
  value as { readonly _tag?: string; readonly reason?: string };

/**
 * The harness a `Downloader` implementation provides so one suite can run
 * against the verified Downloader layer, TestDownloader, or a plugin-contributed
 * downloader. `tempDir` is the destination directory the suite writes into;
 * `read`/`listDir` are relative to it. `serveSource` registers the bytes a
 * source URL resolves to. The optional `egress` hooks expose the byte/call
 * accounting needed to assert the egress fence (every byte flows through the
 * resolved `HttpClient`); omit them for a downloader with no observable egress.
 */
export interface DownloaderContractHarness {
  readonly name?: string;
  readonly service: DownloaderShape;
  readonly tempDir: AbsolutePath;
  readonly serveSource: (url: string, bytes: Uint8Array) => Effect.Effect<void>;
  readonly read: (filename: string) => Effect.Effect<Uint8Array | null>;
  readonly listDir: () => Effect.Effect<ReadonlyArray<string>>;
  readonly events: () => Effect.Effect<ReadonlyArray<LandoEvent>>;
  /** Scripted transient and HTTP-status failures; required so the retry contract always runs. */
  readonly failures: {
    readonly reset: (url: string, count: number) => Effect.Effect<void>;
    readonly status: (
      url: string,
      status: number,
      options?: { readonly retryAfter?: string; readonly count?: number },
    ) => Effect.Effect<void>;
    readonly nextRetry: Effect.Effect<void>;
  };
  readonly egress?: {
    readonly streamCallCount: () => Effect.Effect<number>;
    readonly bytesStreamed: () => Effect.Effect<number>;
  };
}

/**
 * Run the `Downloader` contract assertions against a harness. Asserts (in
 * order): capability declaration; a verified `https://` download streams fresh
 * bytes and returns sha256+size (`fromCache:false`); an identical re-request is
 * served from the verified cache with no egress; `offline` + uncached fails
 * with `DownloadOfflineError` and issues no egress; a checksum mismatch is
 * rejected; a size mismatch is rejected; `http://` and bare `file://` sources
 * are rejected; a destination filename escaping the directory is rejected; a
 * successful file download leaves no temp file (atomic rename); an interrupted
 * file download leaves no temp file and the destination fully absent or fully
 * complete (never torn); lifecycle events are published and a secret in the URL
 * query / userinfo / caller fields never appears in any event; and (when the
 * harness exposes egress) a network miss issues exactly one GET call whose
 * byte count equals the downloaded size.
 */
export const runDownloaderContract = Effect.fnUntraced(function* (harness: DownloaderContractHarness) {
  yield* runDownloaderRetryContract(harness);
  const service = harness.service;
  const download = (
    request: Parameters<DownloaderShape["download"]>[0],
  ): Effect.Effect<DownloadResult, unknown> => Effect.scoped(service.download(request));
  const failWith =
    (assertion: string) =>
    (cause: unknown): ContractFailure =>
      downloaderContractFailure(assertion, cause);
  const dir = harness.tempDir;

  yield* requireDownloaderContract(
    typeof service.id === "string" && service.id.length > 0,
    "the downloader declares a non-empty id",
    service.id,
  );
  yield* requireDownloaderContract(
    Array.isArray(service.capabilities.schemes) && service.capabilities.schemes.includes("https"),
    "capabilities declare the https scheme",
    service.capabilities,
  );

  const payload = new TextEncoder().encode("contract artifact payload");
  const expectedSha256 = sha256HexDigest(payload);
  const okUrl = "https://contract.test/artifact.bin";
  yield* harness.serveSource(okUrl, payload);
  const created = yield* download({
    url: okUrl,
    destination: { kind: "file", directory: dir, filename: "artifact.bin" },
    expectedSha256,
    expectedSizeBytes: payload.length,
    callerId: "contract",
  }).pipe(mapFailures(failWith("a verified https download succeeds")));
  yield* requireDownloaderContract(
    created.fromCache === false && created.sha256 === expectedSha256 && created.sizeBytes === payload.length,
    "the first download streams fresh bytes and returns sha256+size",
    created,
  );
  const onDisk = yield* harness.read("artifact.bin");
  yield* requireDownloaderContract(
    onDisk !== null && onDisk.length === payload.length,
    "the verified file is written to the destination",
    onDisk?.length,
  );

  const cacheCallsBefore = harness.egress ? yield* harness.egress.streamCallCount() : 0;
  const cached = yield* download({
    url: okUrl,
    destination: { kind: "file", directory: dir, filename: "artifact.bin" },
    expectedSha256,
    expectedSizeBytes: payload.length,
  }).pipe(mapFailures(failWith("a cached re-request resolves")));
  yield* requireDownloaderContract(
    cached.fromCache === true,
    "an identical re-request is served from the verified cache",
    cached,
  );
  if (harness.egress) {
    const cacheCallsAfter = yield* harness.egress.streamCallCount();
    yield* requireDownloaderContract(cacheCallsAfter === cacheCallsBefore, "a cache hit issues no egress", {
      cacheCallsBefore,
      cacheCallsAfter,
    });
  }

  const offlineUrl = "https://contract.test/offline.bin";
  yield* harness.serveSource(offlineUrl, payload);
  const offlineCallsBefore = harness.egress ? yield* harness.egress.streamCallCount() : 0;
  const offlineResult = yield* Effect.result(
    download({
      url: offlineUrl,
      destination: { kind: "file", directory: dir, filename: "offline.bin" },
      expectedSha256,
      offline: true,
    }),
  );
  yield* requireDownloaderContract(
    Result.isFailure(offlineResult) &&
      downloaderErrorLeft(offlineResult.failure)._tag === "DownloadOfflineError",
    "offline + uncached fails with DownloadOfflineError",
    offlineResult,
  );
  if (harness.egress) {
    const offlineCallsAfter = yield* harness.egress.streamCallCount();
    yield* requireDownloaderContract(
      offlineCallsAfter === offlineCallsBefore,
      "an offline cache miss issues no egress",
      { offlineCallsBefore, offlineCallsAfter },
    );
  }

  const checksumUrl = "https://contract.test/checksum.bin";
  yield* harness.serveSource(checksumUrl, payload);
  const checksumResult = yield* Effect.result(
    download({
      url: checksumUrl,
      destination: { kind: "memory" },
      expectedSha256: "a".repeat(64),
    }),
  );
  yield* requireDownloaderContract(
    Result.isFailure(checksumResult) &&
      downloaderErrorLeft(checksumResult.failure)._tag === "DownloadChecksumError",
    "a checksum mismatch is rejected with DownloadChecksumError",
    checksumResult,
  );

  const sizeUrl = "https://contract.test/size.bin";
  yield* harness.serveSource(sizeUrl, payload);
  const sizeResult = yield* Effect.result(
    download({
      url: sizeUrl,
      destination: { kind: "memory" },
      expectedSizeBytes: payload.length + 1,
    }),
  );
  yield* requireDownloaderContract(
    Result.isFailure(sizeResult) &&
      downloaderErrorLeft(sizeResult.failure)._tag === "DownloadSizeMismatchError",
    "a size mismatch is rejected with DownloadSizeMismatchError",
    sizeResult,
  );

  const schemeResult = yield* Effect.result(
    download({ url: "http://contract.test/insecure.bin", destination: { kind: "memory" } }),
  );
  yield* requireDownloaderContract(
    Result.isFailure(schemeResult) &&
      downloaderErrorLeft(schemeResult.failure)._tag === "DownloadSourceForbiddenError" &&
      downloaderErrorLeft(schemeResult.failure).reason === "scheme",
    "an http:// source is rejected with reason scheme",
    schemeResult,
  );

  const fileResult = yield* Effect.result(
    download({ url: "file:///tmp/contract.bin", destination: { kind: "memory" } }),
  );
  yield* requireDownloaderContract(
    Result.isFailure(fileResult) &&
      downloaderErrorLeft(fileResult.failure)._tag === "DownloadSourceForbiddenError" &&
      downloaderErrorLeft(fileResult.failure).reason === "file-source",
    "a bare file:// source is rejected with reason file-source",
    fileResult,
  );

  const escapeResult = yield* Effect.result(
    download({
      url: okUrl,
      destination: { kind: "file", directory: dir, filename: "../escape.bin" },
      expectedSha256,
    }),
  );
  yield* requireDownloaderContract(
    Result.isFailure(escapeResult) &&
      downloaderErrorLeft(escapeResult.failure)._tag === "DownloadSourceForbiddenError" &&
      downloaderErrorLeft(escapeResult.failure).reason === "destination-escape",
    "a destination filename escaping the directory is rejected",
    escapeResult,
  );

  const afterSuccess = yield* harness.listDir();
  yield* requireDownloaderContract(
    afterSuccess.includes("artifact.bin") && !afterSuccess.some((f) => f.includes(".tmp-")),
    "a successful download leaves the destination and no temp file",
    afterSuccess,
  );

  const interruptUrl = "https://contract.test/interrupt.bin";
  yield* harness.serveSource(interruptUrl, payload);
  const fiber = yield* Effect.forkChild(
    download({
      url: interruptUrl,
      destination: { kind: "file", directory: dir, filename: "interrupt.bin" },
      expectedSha256,
    }),
  );
  yield* Fiber.interrupt(fiber);
  const afterInterrupt = yield* harness.listDir();
  yield* requireDownloaderContract(
    !afterInterrupt.some((f) => f.includes(".tmp-")),
    "an interrupted download leaves no temp file",
    afterInterrupt,
  );
  const interruptedFile = yield* harness.read("interrupt.bin");
  yield* requireDownloaderContract(
    interruptedFile === null || interruptedFile.length === payload.length,
    "an interrupted download leaves the destination absent or complete, never torn",
    interruptedFile?.length,
  );

  const secret = "ULW-DLC-SECRET-d41d8cd9f00b2";
  const secretUrl = `https://user:${secret}@contract.test/s?token=${secret}`;
  yield* harness.serveSource(secretUrl, payload);
  yield* download({
    url: secretUrl,
    destination: { kind: "memory" },
    expectedSha256,
    callerId: `caller-${secret}`,
    redactionTokens: [secret],
  }).pipe(mapFailures(failWith("a secret-bearing download succeeds")));
  const events = yield* harness.events();
  yield* requireDownloaderContract(
    events.some((e) => e._tag === "pre-download") && events.some((e) => e._tag === "post-download"),
    "pre-download and post-download events are published",
    events.map((e) => e._tag),
  );
  yield* requireDownloaderContract(
    !JSON.stringify(events).includes(secret),
    "a secret in the URL query / userinfo / caller fields never appears in an event",
    { sample: events[0] },
  );

  if (harness.egress) {
    const egressUrl = "https://contract.test/egress.bin";
    yield* harness.serveSource(egressUrl, payload);
    const callsBefore = yield* harness.egress.streamCallCount();
    const bytesBefore = yield* harness.egress.bytesStreamed();
    const egressResult = yield* download({
      url: egressUrl,
      destination: { kind: "memory" },
      expectedSha256,
    }).pipe(mapFailures(failWith("an egress-observed download succeeds")));
    const callsAfter = yield* harness.egress.streamCallCount();
    const bytesAfter = yield* harness.egress.bytesStreamed();
    yield* requireDownloaderContract(
      callsAfter - callsBefore === 1,
      "a network miss issues exactly one egress GET call",
      { callsBefore, callsAfter },
    );
    yield* requireDownloaderContract(
      bytesAfter - bytesBefore === egressResult.sizeBytes,
      "every downloaded byte flows through the resolved HttpClient",
      { bytesBefore, bytesAfter, sizeBytes: egressResult.sizeBytes },
    );
  }
});
