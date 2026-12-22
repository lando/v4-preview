import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { mapStreamCause } from "@lando/sdk/command-result";
import { type DataTransferError, SqlDumpCompressionError } from "@lando/sdk/errors";
import type { ArchiveFormat, DataTransferResult } from "@lando/sdk/schema";
import { mapVerifiedStreamFailures, persistVerifiedStream } from "@lando/sdk/verified-stream";
import { type Cause, Effect, type Scope, Stream, absurd } from "effect";
import { dumpTransferError } from "./dump-transfer-error.ts";

export type DumpCompression = "gzip" | "zstd" | "none";

/** The snapshot archive format each `--compression` value selects. */
export const snapshotArchiveFormat = {
  gzip: "tar.gz",
  zstd: "tar.zst",
  none: "tar",
} as const satisfies Record<DumpCompression, ArchiveFormat>;

const GZIP_MAGIC = [0x1f, 0x8b] as const;
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;

export const isGzipPath = (path: string): boolean => basename(path).toLowerCase().endsWith(".gz");

export const isZstdPath = (path: string): boolean => basename(path).toLowerCase().endsWith(".zst");

export const compressionFromExportPath = (path: string): DumpCompression => {
  if (isZstdPath(path)) return "zstd";
  if (isGzipPath(path)) return "gzip";
  return "none";
};

export const detectDumpCompression = (prefix: Uint8Array): DumpCompression => {
  if (prefix.length >= 2 && prefix[0] === GZIP_MAGIC[0] && prefix[1] === GZIP_MAGIC[1]) return "gzip";
  if (
    prefix.length >= 4 &&
    prefix[0] === ZSTD_MAGIC[0] &&
    prefix[1] === ZSTD_MAGIC[1] &&
    prefix[2] === ZSTD_MAGIC[2] &&
    prefix[3] === ZSTD_MAGIC[3]
  ) {
    return "zstd";
  }
  return "none";
};

const appendBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const output = new Uint8Array(left.byteLength + right.byteLength);
  output.set(left);
  output.set(right, left.byteLength);
  return output;
};

const DUMP_PREFIX_LIMIT = 16;

export const collectDumpPrefix = (chunk: Uint8Array, prefix: Uint8Array): Uint8Array =>
  prefix.byteLength >= DUMP_PREFIX_LIMIT ? prefix : appendBytes(prefix, chunk);

const streamThrough = (
  source: ReadableStream<Uint8Array>,
  compression: Exclude<DumpCompression, "none">,
  operation: "compress" | "decompress",
  level?: number,
): ReadableStream<Uint8Array> => {
  switch (operation) {
    case "compress":
      return source.pipeThrough(
        level === undefined
          ? new CompressionStream(compression)
          : new CompressionStream(compression, { level }),
      );
    case "decompress":
      return source.pipeThrough(new DecompressionStream(compression));
    default:
      return absurd(operation);
  }
};

const dumpCompressionError = (input: {
  readonly path: string;
  readonly compression: Exclude<DumpCompression, "none">;
  readonly operation: "compress" | "decompress";
  readonly cause: unknown;
}): SqlDumpCompressionError =>
  new SqlDumpCompressionError({
    ...input,
    message:
      input.operation === "compress"
        ? `Failed to compress dump file: ${input.path}`
        : `Failed to decompress dump file: ${input.path}`,
    remediation:
      input.operation === "compress"
        ? "Retry the export. If compression fails again, rerun with --debug --trace and report the failure with those diagnostics."
        : "Confirm the dump starts with gzip or zstd magic bytes, then retry the import.",
  });

export const readHostFile = (path: string): Stream.Stream<Uint8Array, DataTransferError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const readFailure = (cause: unknown) => dumpTransferError("read", path, cause);
      const reader = yield* Effect.acquireRelease(
        Effect.try({ try: () => Bun.file(path).stream().getReader(), catch: readFailure }),
        (owned) => Effect.promise(() => owned.cancel().catch(() => undefined)),
      );
      return Stream.unfold(undefined, () =>
        Effect.tryPromise({ try: () => reader.read(), catch: readFailure }).pipe(
          Effect.map((next) => (next.done ? undefined : ([next.value, undefined] as const))),
        ),
      );
    }),
  );

export const transformDumpStream = <E, R>(
  body: Stream.Stream<Uint8Array, E, R>,
  input: {
    readonly path: string;
    readonly compression: Exclude<DumpCompression, "none">;
    readonly operation: "compress" | "decompress";
    readonly level?: number;
  },
): Stream.Stream<Uint8Array, E | SqlDumpCompressionError, Exclude<R, Scope.Scope>> =>
  Stream.unwrap(
    Effect.gen(function* () {
      // Web streams squash Causes; retain the original reasons and annotations before the codec.
      let sourceFailure: Cause.Cause<E> | undefined;
      const readable = yield* Stream.toReadableStreamEffect(
        body.pipe(
          mapStreamCause((cause) => {
            sourceFailure = cause;
            return Effect.failCause(cause);
          }),
        ),
      );
      const transformed = yield* Effect.try({
        try: () => streamThrough(readable, input.compression, input.operation, input.level),
        catch: (cause) => dumpCompressionError({ ...input, cause }),
      });
      return Stream.fromReadableStream({
        evaluate: () => transformed,
        onError: (cause) => dumpCompressionError({ ...input, cause }),
      }).pipe(
        mapStreamCause((cause) => Effect.failCause<E | SqlDumpCompressionError>(sourceFailure ?? cause)),
      );
    }),
  );

export const writeDumpTransform = (
  sourcePath: string,
  destPath: string,
  compression: Exclude<DumpCompression, "none">,
  operation: "compress" | "decompress",
  level?: number,
): Effect.Effect<
  { readonly digest: string; readonly sizeBytes: number },
  SqlDumpCompressionError | DataTransferError
> =>
  Effect.scoped(
    Effect.gen(function* () {
      const result = yield* persistVerifiedStream({
        body: transformDumpStream(readHostFile(sourcePath), {
          path: sourcePath,
          compression,
          operation,
          ...(level === undefined ? {} : { level }),
        }),
        destinationPath: destPath,
        mode: 0o600,
      }).pipe(mapVerifiedStreamFailures((cause) => dumpTransferError("persist", destPath, cause)));
      return { digest: result.sha256, sizeBytes: result.sizeBytes };
    }),
  );

export const acquireStagedDump = (parent: string): Effect.Effect<string, DataTransferError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(parent, { recursive: true });
      return mkdtemp(join(parent, ".lando-dump-"));
    },
    catch: (cause) => dumpTransferError("stage", parent, cause),
  });

export const releaseStagedDump = (path: string): Effect.Effect<void> =>
  Effect.promise(() => rm(path, { recursive: true, force: true }));

/** Exports through a staged plaintext file beside the destination, then compresses into place. */
export const withHostDumpCompression = <E, R>(input: {
  readonly path: string;
  readonly compression: DumpCompression;
  readonly compressionLevel?: number;
  readonly transfer: (workingPath: string) => Effect.Effect<DataTransferResult, E, R>;
}): Effect.Effect<DataTransferResult, E | SqlDumpCompressionError | DataTransferError, R> => {
  const compression = input.compression;
  if (compression === "none") return input.transfer(input.path);
  return Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        acquireStagedDump(dirname(input.path)),
        releaseStagedDump,
      );
      const staged = join(directory, "dump");
      const result = yield* input.transfer(staged);
      const compressed = yield* writeDumpTransform(
        staged,
        input.path,
        compression,
        "compress",
        input.compressionLevel,
      );
      return { ...result, ...compressed };
    }),
  );
};

/** Compresses a dump on its way to stdout. Cancelling the result cancels the source stream. */
export const compressDumpStream = <E, R>(
  body: Stream.Stream<Uint8Array, E, R>,
  compression: Exclude<DumpCompression, "none">,
  level?: number,
): Stream.Stream<Uint8Array, E | SqlDumpCompressionError, Exclude<R, Scope.Scope>> =>
  transformDumpStream(body, {
    path: "stdout",
    compression,
    operation: "compress",
    ...(level === undefined ? {} : { level }),
  });
