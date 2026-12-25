import {
  UstarHeaderError,
  TAR_BLOCK_SIZE as blockSize,
  encodeUstarHeader,
  padToBlock,
} from "@lando/container-runtime/tar";
import { ArchiveFormatError } from "@lando/sdk/errors";
import { type Cause, Effect, Stream } from "effect";

export type ArchiveStreamFormat = "tar" | "tar.gz" | "tar.zst";

const decoder = new TextDecoder();

const archiveError = (format: ArchiveStreamFormat, path: string, message: string, cause?: unknown) =>
  new ArchiveFormatError({
    message,
    format,
    archivePath: path,
    ...(cause === undefined ? {} : { cause }),
    remediation: "Recreate the archive and retry the transfer.",
  });

const compressionName = (format: Exclude<ArchiveStreamFormat, "tar">): "gzip" | "zstd" =>
  format === "tar.gz" ? "gzip" : "zstd";

const preserveSourceFailure = <E, R>(
  source: Stream.Stream<Uint8Array, E, R>,
  transform: (body: Stream.Stream<Uint8Array, E, R>) => Stream.Stream<Uint8Array, E | ArchiveFormatError, R>,
): Stream.Stream<Uint8Array, E | ArchiveFormatError, R> =>
  Stream.suspend(() => {
    let sourceFailure: Cause.Cause<E> | undefined;
    return transform(
      source.pipe(
        Stream.catchCause((cause) => {
          sourceFailure = cause;
          return Stream.failCause(cause);
        }),
      ),
    ).pipe(Stream.catchCause((cause) => Stream.failCause(sourceFailure ?? cause)));
  });

const throughCompression = <E, R>(
  source: Stream.Stream<Uint8Array, E, R>,
  format: Exclude<ArchiveStreamFormat, "tar">,
  path: string,
): Stream.Stream<Uint8Array, E | ArchiveFormatError, R> =>
  Stream.unwrap(
    Stream.toReadableStreamEffect(source).pipe(
      Effect.map((readable) =>
        Stream.fromReadableStream({
          evaluate: () => readable.pipeThrough(new CompressionStream(compressionName(format))),
          onError: (cause) => archiveError(format, path, "Failed to encode host archive endpoint.", cause),
          releaseLockOnEnd: true,
        }),
      ),
    ),
  );

const throughDecompression = <E, R>(
  source: Stream.Stream<Uint8Array, E, R>,
  format: Exclude<ArchiveStreamFormat, "tar">,
  path: string,
): Stream.Stream<Uint8Array, E | ArchiveFormatError, R> =>
  Stream.unwrap(
    Stream.toReadableStreamEffect(source).pipe(
      Effect.map((readable) =>
        Stream.fromReadableStream({
          evaluate: () => readable.pipeThrough(new DecompressionStream(compressionName(format))),
          onError: (cause) => archiveError(format, path, "Failed to decode host archive endpoint.", cause),
          releaseLockOnEnd: true,
        }),
      ),
    ),
  );

/** Compress an archive stream, preserving the source failure identity. */
export const encodeCompressionStream = <E, R>(
  source: Stream.Stream<Uint8Array, E, R>,
  format: Exclude<ArchiveStreamFormat, "tar">,
  path: string,
): Stream.Stream<Uint8Array, E | ArchiveFormatError, R> =>
  preserveSourceFailure(source, (body) => throughCompression(body, format, path));

/** Decompress an archive stream, preserving the source failure identity. */
export const decodeCompressionStream = <E, R>(
  source: Stream.Stream<Uint8Array, E, R>,
  format: Exclude<ArchiveStreamFormat, "tar">,
  path: string,
): Stream.Stream<Uint8Array, E | ArchiveFormatError, R> =>
  preserveSourceFailure(source, (body) => throughDecompression(body, format, path));

export const encodeArchiveStream = <E, R>(input: {
  readonly body: Stream.Stream<Uint8Array, E, R>;
  readonly sizeBytes: number;
  readonly format: ArchiveStreamFormat;
  readonly path: string;
}): Stream.Stream<Uint8Array, E | ArchiveFormatError, R> => {
  let header: Uint8Array;
  try {
    header = encodeUstarHeader({ name: "payload", size: input.sizeBytes, mode: 0o644, typeflag: "0" });
  } catch (cause) {
    if (cause instanceof UstarHeaderError)
      throw archiveError("tar", input.path, "Archive payload is too large for the tar header.");
    throw cause;
  }
  const padding = padToBlock(input.sizeBytes);
  // Reject bodies that disagree with the declared size instead of silently
  // treating padding as payload or desynchronizing the archive (#3064).
  const counted = preserveSourceFailure(input.body, (body) =>
    Stream.unwrap(
      Stream.toReadableStreamEffect(body, { strategy: { highWaterMark: 0 } }).pipe(
        Effect.map((source) =>
          Stream.fromAsyncIterable(
            (async function* () {
              let seen = 0;
              for await (const chunk of source) {
                seen += chunk.byteLength;
                if (seen > input.sizeBytes) {
                  throw archiveError(
                    input.format,
                    input.path,
                    `Archive payload is longer than its declared ${input.sizeBytes} bytes.`,
                  );
                }
                yield chunk;
              }
              if (seen !== input.sizeBytes) {
                throw archiveError(
                  input.format,
                  input.path,
                  `Archive payload is ${seen} bytes, shorter than its declared ${input.sizeBytes} bytes.`,
                );
              }
            })(),
            (cause) =>
              cause instanceof ArchiveFormatError
                ? cause
                : archiveError(input.format, input.path, "Failed to encode host archive endpoint.", cause),
          ),
        ),
      ),
    ),
  );
  const tar = Stream.concat(
    Stream.make(header),
    Stream.concat(counted, Stream.make(new Uint8Array(padding + blockSize * 2))),
  );
  return input.format === "tar" ? tar : encodeCompressionStream(tar, input.format, input.path);
};

const append = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  if (left.byteLength === 0) return right;
  const output = new Uint8Array(left.byteLength + right.byteLength);
  output.set(left);
  output.set(right, left.byteLength);
  return output;
};

const tarPayload = async function* (
  source: AsyncIterable<Uint8Array>,
  format: ArchiveStreamFormat,
  path: string,
  maxPayloadBytes: number,
): AsyncGenerator<Uint8Array> {
  let buffered: Uint8Array<ArrayBufferLike> = new Uint8Array();
  let remaining: number | undefined;
  let payloadComplete = false;
  for await (const chunk of source) {
    // Keep consuming to EOF after the payload so a decompressor trailer failure surfaces.
    if (payloadComplete) continue;
    buffered = append(buffered, chunk);
    if (remaining === undefined) {
      if (buffered.byteLength < blockSize) continue;
      const raw = decoder.decode(buffered.subarray(124, 136)).replaceAll("\0", "").trim();
      remaining = raw.length === 0 ? 0 : Number.parseInt(raw, 8);
      if (!Number.isSafeInteger(remaining) || remaining < 0) {
        throw archiveError(format, path, "Archive payload size is not a valid tar octal value.");
      }
      if (remaining > maxPayloadBytes) {
        throw archiveError(format, path, `Archive payload size exceeded ${maxPayloadBytes} bytes.`);
      }
      buffered = buffered.subarray(blockSize);
      if (remaining === 0) {
        payloadComplete = true;
        buffered = new Uint8Array();
      }
    }
    if (remaining > 0 && buffered.byteLength > 0) {
      const count = Math.min(remaining, buffered.byteLength);
      yield buffered.subarray(0, count);
      buffered = buffered.subarray(count);
      remaining -= count;
      if (remaining === 0) {
        payloadComplete = true;
        buffered = new Uint8Array();
      }
    }
  }
  if (remaining === undefined)
    throw archiveError(format, path, "Archive is too small to contain a tar header.");
  if (remaining !== 0) throw archiveError(format, path, "Archive payload is truncated.");
};

export const decodeArchiveStream = <E, R>(input: {
  readonly body: Stream.Stream<Uint8Array, E, R>;
  readonly format: ArchiveStreamFormat;
  readonly path: string;
  readonly maxPayloadBytes: number;
}): Stream.Stream<Uint8Array, E | ArchiveFormatError, R> => {
  return preserveSourceFailure(input.body, (body) => {
    const decoded = input.format === "tar" ? body : throughDecompression(body, input.format, input.path);
    return Stream.unwrap(
      Stream.toReadableStreamEffect(decoded, { strategy: { highWaterMark: 0 } }).pipe(
        Effect.map((source) =>
          Stream.fromAsyncIterable(
            tarPayload(source, input.format, input.path, input.maxPayloadBytes),
            (cause) =>
              cause instanceof ArchiveFormatError
                ? cause
                : archiveError(input.format, input.path, "Failed to decode host archive endpoint.", cause),
          ),
        ),
      ),
    );
  });
};
