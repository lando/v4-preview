/**
 * Downloader-backed archive byte transport for the source-acquisition store.
 * Lives in core (HTTP/Downloader ownership); injected into makeSourceStore transports.
 */
import { type BigIntStats, constants } from "node:fs";
import { lstat, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as LandoEventService from "@lando/engine/services/event-service";
import { layer as downloaderLayer } from "@lando/http-client/downloader";
import { layer as httpClientLayer } from "@lando/http-client/live";
import { sha256Hex } from "@lando/sdk/digest";
import { DownloadPersistError, isErrnoCode } from "@lando/sdk/errors";
import type { DownloadResult } from "@lando/sdk/schema";
import { Downloader } from "@lando/sdk/services";
import type { ArchiveTransport } from "@lando/source-acquisition";
import { Cause, Context, Effect, Exit, Layer } from "effect";

export interface AuthenticatedArchiveTransport extends ArchiveTransport {
  readonly fetch: (
    url: string,
    options?: {
      readonly authorization?: string;
      readonly redactionTokens?: ReadonlyArray<string>;
      readonly signal?: AbortSignal;
    },
  ) => Promise<Uint8Array>;
}

// The temp file's name is what download failures report ("Couldn't download composer.phar from …").
const downloadFilename = (url: string): string => {
  const segment = new URL(url).pathname.split("/").pop() ?? "";
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u.test(segment) ? segment : "archive";
};

const receiptFailure = () =>
  new DownloadPersistError({
    message: "The downloaded archive could not be verified against its file receipt.",
    remediation: "Retry the download and check that the temporary directory is writable and private.",
  });

const sameEntry = (a: BigIntStats, b: BigIntStats) =>
  a.ino !== 0n && a.dev === b.dev && a.ino === b.ino && !b.isSymbolicLink();

const createStage = async () => {
  const directory = await mkdtemp(join(tmpdir(), "lando-archive-fetch-"));
  const initial = await lstat(directory, { bigint: true });
  // Without a usable initial identity even recursive cleanup would be unsafe.
  if (!initial.isDirectory() || initial.isSymbolicLink() || initial.ino === 0n) throw receiptFailure();
  const ownsDirectory = async () => {
    const current = await lstat(directory, { bigint: true }).catch((error: unknown) => {
      if (isErrnoCode(error, "ENOENT")) return undefined;
      throw error;
    });
    return current?.isDirectory() && sameEntry(initial, current);
  };
  return { directory, ownsDirectory };
};

const captureArchive = async (
  stage: Awaited<ReturnType<typeof createStage>>,
  filename: string,
  requestedUrl: string,
  { url, kind, path, sizeBytes, sha256 }: DownloadResult,
  signal?: AbortSignal,
) => {
  const expected = join(stage.directory, filename);
  if (
    url !== requestedUrl ||
    kind !== "file" ||
    (path !== undefined && path !== expected) ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    !/^[a-f0-9]{64}$/u.test(sha256) ||
    !(await stage.ownsDirectory())
  )
    throw receiptFailure();

  const initial = await lstat(expected, { bigint: true });
  const stable = (entry: BigIntStats) =>
    entry.isFile() &&
    entry.nlink === 1n &&
    entry.size === BigInt(sizeBytes) &&
    sameEntry(initial, entry) &&
    initial.mtimeNs === entry.mtimeNs &&
    initial.ctimeNs === entry.ctimeNs;
  if (!stable(initial)) throw receiptFailure();

  const file = await open(
    expected,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!stable(await file.stat({ bigint: true }))) throw receiptFailure();
    signal?.throwIfAborted();
    const bytes = new Uint8Array(sizeBytes);
    for (let offset = 0; offset < sizeBytes; ) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, Math.min(64 * 1024, sizeBytes - offset), offset);
      if (bytesRead === 0) throw receiptFailure();
      offset += bytesRead;
    }
    const extra = await file.read(new Uint8Array(1), 0, 1, sizeBytes);
    if (
      extra.bytesRead !== 0 ||
      !stable(await file.stat({ bigint: true })) ||
      !stable(await lstat(expected, { bigint: true })) ||
      !(await stage.ownsDirectory()) ||
      sha256Hex(bytes) !== sha256
    )
      throw receiptFailure();
    return bytes;
  } finally {
    await file.close();
  }
};

export const makeArchiveTransport = (
  retainedDownloader?: typeof Downloader.Service,
  requestContext: Context.Context<never> = Context.empty(),
): AuthenticatedArchiveTransport => ({
  fetch: async (url, options) => {
    const signal = options?.signal;
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const filename = downloadFilename(url);
          const stage = yield* Effect.acquireRelease(
            Effect.tryPromise({ try: createStage, catch: receiptFailure }),
            (stage) =>
              Effect.promise(async () => {
                if (await stage.ownsDirectory()) await rm(stage.directory, { recursive: true, force: true });
              }),
          );
          const downloader = yield* Downloader;
          const result = yield* downloader.download({
            url,
            ...(options?.authorization === undefined
              ? {}
              : { headers: [{ name: "authorization", value: options.authorization }] }),
            ...(options?.redactionTokens === undefined ? {} : { redactionTokens: options.redactionTokens }),
            destination: { kind: "file", directory: stage.directory, filename },
          });
          // Wait for the handle to close before releasing the directory, including on cancellation.
          return yield* Effect.uninterruptible(
            Effect.tryPromise(() => captureArchive(stage, filename, url, result, signal)).pipe(
              Effect.catch(({ cause }) =>
                signal?.aborted && cause === signal.reason ? Effect.interrupt : Effect.fail(receiptFailure()),
              ),
            ),
          );
        }).pipe(
          Effect.provide(
            retainedDownloader === undefined
              ? downloaderLayer.pipe(
                  Layer.provide(httpClientLayer.pipe(Layer.provide(LandoEventService.layer))),
                )
              : Layer.succeed(Downloader, retainedDownloader),
          ),
          Effect.provide(requestContext),
        ),
      ),
      signal === undefined ? undefined : { signal },
    );
    if (Exit.isSuccess(exit)) return exit.value;
    if (Cause.hasInterruptsOnly(exit.cause)) signal?.throwIfAborted();
    throw Cause.squash(exit.cause);
  },
});

export const defaultArchiveTransport = makeArchiveTransport();
