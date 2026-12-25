import { dirname } from "node:path";
import { END_OF_ARCHIVE, TAR_BLOCK_SIZE, encodeUstarHeader, padToBlock } from "@lando/container-runtime/tar";
import { ArchiveFormatError, type DataTransferError, type SqlDumpCompressionError } from "@lando/sdk/errors";
import { ArchiveFormat } from "@lando/sdk/schema";
import { mapVerifiedStreamFailures, persistVerifiedStream } from "@lando/sdk/verified-stream";
import { syncDirectory } from "@lando/state-store/atomic";
import { Effect, Schema, type Scope, Stream } from "effect";

import { type DumpCompression, readHostFile, transformDumpStream } from "./compression.ts";
import { dumpTransferError } from "./dump-transfer-error.ts";
import { SQLITE_HEADER_BYTES, isSqliteDatabaseHeader } from "./sqlite-header.ts";

const SQLITE_ARCHIVE_NAME = "database.sqlite";

const archiveCompression = {
  tar: "none",
  "tar.gz": "gzip",
  "tar.zst": "zstd",
} as const satisfies Record<ArchiveFormat, DumpCompression>;

/** The formats a SQLite snapshot can be stored in, and so the only ones a restore accepts. */
export const isSqliteArchiveFormat = Schema.is(ArchiveFormat);

type ArchiveCodecError = ArchiveFormatError | DataTransferError | SqlDumpCompressionError;

const archiveError = (message: string) =>
  new ArchiveFormatError({
    message,
    remediation: "Use a matching SQLite snapshot created by lando db:snapshot.",
  });

/** Name the file and the underlying I/O reason; callers report only this failure's message. */
const persistFailure = (path: string) =>
  mapVerifiedStreamFailures((error) => dumpTransferError("persist", path, error.cause ?? error));

const throughCodec = (
  body: Stream.Stream<Uint8Array, ArchiveCodecError>,
  path: string,
  format: ArchiveFormat,
  operation: "compress" | "decompress",
): Stream.Stream<Uint8Array, ArchiveCodecError> => {
  const compression = archiveCompression[format];
  return compression === "none" ? body : transformDumpStream(body, { path, compression, operation });
};

const tarText = (bytes: Uint8Array): string => new TextDecoder().decode(bytes).replace(/\0.*$/su, "");

const tarOctal = (bytes: Uint8Array): number | undefined => {
  const text = new TextDecoder().decode(bytes).replaceAll("\0", "").trim();
  if (!/^[0-7]+$/u.test(text)) return undefined;
  const value = Number.parseInt(text, 8);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
};

const sqliteTarSize = (header: Uint8Array): number | undefined => {
  if (header.byteLength !== TAR_BLOCK_SIZE) return undefined;
  if (
    tarText(header.subarray(0, 100)) !== SQLITE_ARCHIVE_NAME ||
    header[156] !== 48 ||
    tarText(header.subarray(257, 263)) !== "ustar" ||
    tarText(header.subarray(263, 265)) !== "00" ||
    header.subarray(157, 257).some((byte) => byte !== 0) ||
    header.subarray(345, 500).some((byte) => byte !== 0)
  )
    return undefined;
  const expectedChecksum = tarOctal(header.subarray(148, 156));
  const actualChecksum = header.reduce(
    (sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte),
    0,
  );
  return expectedChecksum === actualChecksum ? tarOctal(header.subarray(124, 136)) : undefined;
};

const archiveLength = (size: number): number =>
  TAR_BLOCK_SIZE + size + padToBlock(size) + END_OF_ARCHIVE.byteLength;

/** Enough of the archive to reject a wrong entry or a non-SQLite payload before emitting any of it. */
const ARCHIVE_LEAD_BYTES = TAR_BLOCK_SIZE + SQLITE_HEADER_BYTES;

/**
 * Emits the database from an uncompressed archive. The header fixes the exact archive length, so a
 * body that runs past it fails on the first extra byte and one that ends early fails at its end.
 */
const sqliteTarPayload = <E, R>(archive: Stream.Stream<Uint8Array, E, R>) =>
  Stream.suspend(() => {
    let lead: Uint8Array = new Uint8Array();
    let size: number | undefined;
    let position = 0;
    const accept = (chunk: Uint8Array): Uint8Array | ArchiveFormatError => {
      let bytes = chunk;
      if (size === undefined) {
        lead = Buffer.concat([lead, chunk]);
        if (lead.byteLength < ARCHIVE_LEAD_BYTES) return new Uint8Array();
        size = sqliteTarSize(lead.subarray(0, TAR_BLOCK_SIZE));
        if (
          size === undefined ||
          size < SQLITE_HEADER_BYTES ||
          !isSqliteDatabaseHeader(lead.subarray(TAR_BLOCK_SIZE, ARCHIVE_LEAD_BYTES))
        )
          return archiveError("The archive is missing a SQLite payload.");
        bytes = lead;
      }
      const start = position;
      position += bytes.byteLength;
      if (position > archiveLength(size))
        return archiveError("The archive is longer than its header declares.");
      const payloadEnd = Math.max(0, TAR_BLOCK_SIZE + size - start);
      if (bytes.subarray(payloadEnd).some((byte) => byte !== 0))
        return archiveError("The archive has data after its SQLite payload.");
      return bytes.subarray(Math.max(0, TAR_BLOCK_SIZE - start), payloadEnd);
    };
    return archive.pipe(
      Stream.mapEffect((chunk) => {
        const accepted = accept(chunk);
        return accepted instanceof ArchiveFormatError ? Effect.fail(accepted) : Effect.succeed(accepted);
      }),
      Stream.concat(
        Stream.suspend(() =>
          size !== undefined && position === archiveLength(size)
            ? Stream.empty
            : Stream.fail(archiveError("The archive is shorter than its header declares.")),
        ),
      ),
    );
  });

/** The payload must keep the size its tar header already recorded. */
const unchangedPayload = (path: string, size: number) =>
  Stream.suspend(() => {
    const changed = archiveError("SQLite snapshot payload changed while archiving.");
    let copied = 0;
    return readHostFile(path).pipe(
      Stream.mapEffect((chunk) => {
        copied += chunk.byteLength;
        return copied > size ? Effect.fail(changed) : Effect.succeed(chunk);
      }),
      Stream.concat(Stream.suspend(() => (copied === size ? Stream.empty : Stream.fail(changed)))),
    );
  });

/** Archives a database at `archivePath`; the digest and size describe the stored, compressed bytes. */
export const packSqliteTarFile = Effect.fn("Sql.packSqliteTarFile")(function* (
  payloadPath: string,
  archivePath: string,
  format: ArchiveFormat,
): Effect.fn.Return<{ readonly digest: string; readonly sizeBytes: number }, ArchiveCodecError, Scope.Scope> {
  const size = Bun.file(payloadPath).size;
  const header = yield* Effect.try({
    try: () => encodeUstarHeader({ name: SQLITE_ARCHIVE_NAME, size, mode: 0o644, typeflag: "0" }),
    catch: (cause) => archiveError(`Cannot archive the SQLite database: ${String(cause)}`),
  });
  const tar = Stream.make(header).pipe(
    Stream.concat(unchangedPayload(payloadPath, size)),
    Stream.concat(Stream.make(new Uint8Array(padToBlock(size)), END_OF_ARCHIVE)),
  );
  const stored = yield* persistVerifiedStream({
    body: throughCodec(tar, archivePath, format, "compress"),
    destinationPath: archivePath,
    mode: 0o600,
  }).pipe(persistFailure(archivePath));
  yield* Effect.tryPromise({
    try: () => syncDirectory(dirname(archivePath)),
    catch: (cause) => dumpTransferError("persist", archivePath, cause),
  });
  return { digest: stored.sha256, sizeBytes: stored.sizeBytes };
}, Effect.scoped);

/** Extracts a verified archive, leaving `destPath` untouched unless the whole archive is well formed. */
export const unpackSqliteTarFile = Effect.fn("Sql.unpackSqliteTarFile")(function* (
  archivePath: string,
  destPath: string,
  format: ArchiveFormat,
): Effect.fn.Return<void, ArchiveCodecError, Scope.Scope> {
  yield* persistVerifiedStream({
    body: sqliteTarPayload(throughCodec(readHostFile(archivePath), archivePath, format, "decompress")),
    destinationPath: destPath,
    // The database uid reads this inside its private helper scratch, and can differ from the host user.
    mode: 0o644,
  }).pipe(persistFailure(destPath));
}, Effect.scoped);
