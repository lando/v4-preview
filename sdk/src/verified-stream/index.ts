/**
 * `@lando/sdk/verified-stream` — stream -> SHA-256 -> temp-file -> atomic-rename helper.
 *
 * Pipes a `Stream<Uint8Array>` through a SHA-256 hasher while writing
 * incrementally to a unique temp file on the destination filesystem, verifies
 * the expected checksum/size, then atomically renames onto the destination on
 * success. The temp file is removed on stream failure, checksum mismatch, size
 * mismatch, persistence failure, and `Effect.interrupt`; a verified rename never
 * fires until both checks pass, so an existing destination is never clobbered by
 * a bad fetch.
 */
import { createHash, randomUUID } from "node:crypto";
import { type FileHandle, lstat, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";

import { Effect, Predicate, Ref, type Scope, Stream } from "effect";
import { VerifiedStreamError, persistenceError } from "./errors.ts";

export { VerifiedStreamError } from "./errors.ts";
export { mapVerifiedStreamFailures } from "./map-failures.ts";

export interface VerifiedStreamResult {
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface PersistVerifiedStreamParams<E, R = never> {
  readonly body: Stream.Stream<Uint8Array, E, R>;
  readonly destinationPath: string;
  readonly expectedSha256?: string | undefined;
  readonly expectedSizeBytes?: number | undefined;
  readonly mode?: number | undefined;
  /**
   * Prepare the empty temp file at `path`, open as `file`, before consuming or writing any payload bytes.
   * Runs after `mode` is set.
   */
  readonly beforeWrite?: ((path: string, file: FileHandle) => Promise<void>) | undefined;
  /** Override the temp-suffix generator (tests). */
  readonly randomId?: (() => string) | undefined;
}

export interface CollectVerifiedStreamParams<E, R = never> {
  readonly body: Stream.Stream<Uint8Array, E, R>;
  readonly expectedSha256?: string | undefined;
  readonly expectedSizeBytes?: number | undefined;
}

const removeIfPresent = (path: string): Promise<void> =>
  unlink(path)
    .then(() => undefined)
    .catch(() => undefined);

const sizeMismatch = (sizeBytes: number, expectedSizeBytes: number): VerifiedStreamError =>
  new VerifiedStreamError({
    reason: "size",
    message: `Downloaded size ${sizeBytes} does not match expected ${expectedSizeBytes}.`,
    expectedSizeBytes,
    actualSizeBytes: sizeBytes,
  });

const invalidExpectedSize = (expectedSizeBytes: number | undefined): VerifiedStreamError | undefined =>
  expectedSizeBytes !== undefined && (!Number.isSafeInteger(expectedSizeBytes) || expectedSizeBytes < 0)
    ? new VerifiedStreamError({
        reason: "size",
        message: "Expected download size must be a nonnegative safe integer.",
        expectedSizeBytes,
        actualSizeBytes: 0,
      })
    : undefined;

const verify = (
  sha256: string,
  sizeBytes: number,
  expectedSha256: string | undefined,
  expectedSizeBytes: number | undefined,
): VerifiedStreamError | undefined => {
  if (expectedSizeBytes !== undefined && sizeBytes !== expectedSizeBytes) {
    return sizeMismatch(sizeBytes, expectedSizeBytes);
  }
  if (expectedSha256 !== undefined && sha256 !== expectedSha256) {
    return new VerifiedStreamError({
      reason: "checksum",
      message: "Downloaded checksum does not match the expected SHA-256.",
      expectedSha256,
      actualSha256: sha256,
    });
  }
  return undefined;
};

const isMissing = (cause: unknown): boolean =>
  Predicate.hasProperty(cause, "code") && (cause.code === "ENOENT" || cause.code === "ENOTDIR");

const notReplaceable = (): VerifiedStreamError =>
  new VerifiedStreamError({
    reason: "persist",
    message: "The destination exists and is not a regular file.",
  });

/** Throws unless the destination is absent or resolves to a regular file. Inspection errors fail closed. */
const assertReplaceableDestination = async (path: string): Promise<void> => {
  const info = await stat(path).catch(async (cause: unknown) => {
    if (!isMissing(cause)) throw cause;
    // A dangling symlink exists even though its target doesn't; renaming would replace the link.
    const link = await lstat(path).catch((linkCause: unknown) => {
      if (isMissing(linkCause)) return undefined;
      throw linkCause;
    });
    if (link !== undefined) throw notReplaceable();
    return undefined;
  });
  if (info !== undefined && !info.isFile()) throw notReplaceable();
};

/**
 * Stream `body` into `destinationPath` atomically with checksum/size
 * verification. Requires an ambient `Scope`: a finalizer removes the temp file
 * unless the verified rename committed. An existing destination must be a
 * regular file: renaming over a named pipe, socket, device, or directory would
 * replace it rather than write into it, so that fails before any bytes are read.
 */
export const persistVerifiedStream = Effect.fn("VerifiedStream.persist")(function* <E, R>(
  params: PersistVerifiedStreamParams<E, R>,
): Effect.fn.Return<VerifiedStreamResult, E | VerifiedStreamError, Scope.Scope | R> {
  const invalidSize = invalidExpectedSize(params.expectedSizeBytes);
  if (invalidSize !== undefined) return yield* Effect.fail(invalidSize);
  yield* Effect.tryPromise({
    try: () => assertReplaceableDestination(params.destinationPath),
    catch: (cause) => persistenceError("Failed to inspect the destination.", params.destinationPath, cause),
  });
  const tempPath = `${params.destinationPath}.tmp-${params.randomId?.() ?? randomUUID()}`;
  const committed = yield* Ref.make(false);

  yield* Effect.tryPromise({
    try: () => mkdir(dirname(params.destinationPath), { recursive: true, mode: 0o755 }),
    catch: (cause) =>
      persistenceError("Failed to create destination directory.", params.destinationPath, cause),
  });

  const handle = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => open(tempPath, "wx", params.mode ?? 0o644),
      catch: (cause) => persistenceError("Failed to open temp file.", params.destinationPath, cause),
    }),
    (h) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => h.close().catch(() => undefined));
        if (!(yield* Ref.get(committed))) yield* Effect.promise(() => removeIfPresent(tempPath));
      }),
  );

  if (params.mode !== undefined) {
    const mode = params.mode;
    yield* Effect.tryPromise({
      try: () => handle.chmod(mode),
      catch: (cause) => persistenceError("Failed to set file mode.", params.destinationPath, cause),
    });
  }

  if (params.beforeWrite !== undefined) {
    const beforeWrite = params.beforeWrite;
    // Left running after an interrupt, it could still hold the temp file when the finalizer deletes it.
    yield* Effect.tryPromise({
      try: () => beforeWrite(tempPath, handle),
      catch: (cause) =>
        new VerifiedStreamError({ reason: "persist", message: "Failed to prepare temp file.", cause }),
    }).pipe(Effect.uninterruptible);
  }

  const hash = createHash("sha256");
  const size = yield* Ref.make(0);

  yield* Stream.runForEach(params.body, (chunk) =>
    Effect.gen(function* () {
      const nextSize = (yield* Ref.get(size)) + chunk.length;
      if (params.expectedSizeBytes !== undefined && nextSize > params.expectedSizeBytes) {
        return yield* Effect.fail(sizeMismatch(nextSize, params.expectedSizeBytes));
      }
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = yield* Effect.tryPromise({
          try: () => handle.write(chunk.subarray(offset)),
          catch: (cause) =>
            persistenceError("Failed to write artifact bytes.", params.destinationPath, cause),
        });
        if (
          !Number.isSafeInteger(bytesWritten) ||
          bytesWritten <= 0 ||
          bytesWritten > chunk.length - offset
        ) {
          return yield* Effect.fail(
            new VerifiedStreamError({ reason: "persist", message: "Failed to write artifact bytes." }),
          );
        }
        offset += bytesWritten;
      }
      hash.update(chunk);
      yield* Ref.set(size, nextSize);
    }),
  );

  const sizeBytes = yield* Ref.get(size);
  const sha256 = hash.digest("hex");

  const mismatch = verify(sha256, sizeBytes, params.expectedSha256, params.expectedSizeBytes);
  if (mismatch !== undefined) {
    return yield* Effect.fail(mismatch);
  }

  yield* Effect.uninterruptible(
    Effect.tryPromise({
      try: async () => {
        await handle.sync();
        await handle.close();
        // The destination can change while the body streams; check again right before replacing it.
        await assertReplaceableDestination(params.destinationPath);
        await rename(tempPath, params.destinationPath);
      },
      catch: (cause) => persistenceError("Failed to persist artifact.", params.destinationPath, cause),
    }),
  );
  yield* Ref.set(committed, true);

  return { sha256, sizeBytes } satisfies VerifiedStreamResult;
});

/**
 * Buffer `body` in memory, hashing and counting bytes, and verify the expected
 * checksum/size. No disk is touched. Use only when the caller explicitly wants
 * an in-memory download.
 */
export const collectVerifiedStream = Effect.fn("VerifiedStream.collect")(function* <E, R>(
  params: CollectVerifiedStreamParams<E, R>,
): Effect.fn.Return<VerifiedStreamResult, E | VerifiedStreamError, R> {
  const invalidSize = invalidExpectedSize(params.expectedSizeBytes);
  if (invalidSize !== undefined) return yield* Effect.fail(invalidSize);
  const hash = createHash("sha256");
  const size = yield* Ref.make(0);

  yield* Stream.runForEach(params.body, (chunk) =>
    Effect.gen(function* () {
      const nextSize = (yield* Ref.get(size)) + chunk.length;
      if (params.expectedSizeBytes !== undefined && nextSize > params.expectedSizeBytes) {
        return yield* Effect.fail(sizeMismatch(nextSize, params.expectedSizeBytes));
      }
      hash.update(chunk);
      yield* Ref.set(size, nextSize);
    }),
  );

  const sizeBytes = yield* Ref.get(size);
  const sha256 = hash.digest("hex");

  const mismatch = verify(sha256, sizeBytes, params.expectedSha256, params.expectedSizeBytes);
  if (mismatch !== undefined) {
    return yield* Effect.fail(mismatch);
  }

  return { sha256, sizeBytes } satisfies VerifiedStreamResult;
});
