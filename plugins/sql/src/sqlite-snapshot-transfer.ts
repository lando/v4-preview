import { snapshotArchivePath } from "@lando/data-mover/snapshot-paths";
import { mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type { ArchiveFormat, SnapshotInfo } from "@lando/sdk/schema";
import { persistVerifiedStream } from "@lando/sdk/verified-stream";
import { Effect, Stream } from "effect";

import { isSqliteArchiveFormat, unpackSqliteTarFile } from "./sqlite-archive.ts";
import { type SqliteSnapshotDeps, sqliteSnapshotCatalogFailure } from "./sqlite-snapshot.ts";

export const stageVerifiedSqliteImport = (
  sourcePath: string,
  destinationPath: string,
  expectedDigest: string,
  service: string,
): Effect.Effect<void, SqlRecoveryUnavailableError> =>
  Effect.scoped(
    persistVerifiedStream({
      body: Stream.fromReadableStream({
        evaluate: () => Bun.file(sourcePath).stream(),
        onError: (cause) => cause,
      }),
      destinationPath,
      expectedSha256: expectedDigest,
      // The host stages bytes for the verified database uid in its isolated helper scratch mount.
      // A host-owned 0600 file would be unreadable when that uid differs from the Lando process.
      mode: 0o644,
    }).pipe(
      Effect.asVoid,
      mapFailures((cause) =>
        sqliteSnapshotCatalogFailure(service, "Cannot stage a verified SQLite import payload.", cause),
      ),
    ),
  );

export const extractSqliteSnapshotArchiveToFile = (
  archive: { readonly path: string; readonly format: ArchiveFormat },
  destPath: string,
  service: string,
): Effect.Effect<void, SqlRecoveryUnavailableError> =>
  unpackSqliteTarFile(archive.path, destPath, archive.format).pipe(
    mapFailures((cause) =>
      cause instanceof DataTransferError
        ? sqliteSnapshotCatalogFailure(service, `Cannot extract the SQLite snapshot for ${service}.`, cause)
        : new SqlRecoveryUnavailableError({
            message: `Snapshot archive for ${service} is not a complete SQLite database archive.`,
            service,
            reason: String(cause),
            remediation: "Use a matching SQLite snapshot created by lando db:snapshot.",
          }),
    ),
  );

/** Copies the stored archive once its recorded digest and size match, and reports its format. */
export const copySqliteSnapshotArchive = (
  deps: Pick<SqliteSnapshotDeps, "paths">,
  info: SnapshotInfo,
  destPath: string,
  service: string,
): Effect.Effect<ArchiveFormat, SqlRecoveryUnavailableError> => {
  const { format } = info;
  if (!isSqliteArchiveFormat(format) || !/^[a-zA-Z0-9_-]+$/u.test(info.id)) {
    return Effect.fail(
      sqliteSnapshotCatalogFailure(
        service,
        "Cannot read the SQLite snapshot archive.",
        "Expected a tar, tar.gz, or tar.zst archive and a snapshot ID without path separators.",
      ),
    );
  }
  return Effect.scoped(
    Effect.gen(function* () {
      const archivePath = yield* snapshotArchivePath(deps.paths, info);
      yield* persistVerifiedStream({
        body: Stream.fromReadableStream({
          evaluate: () => Bun.file(archivePath).stream(),
          onError: (cause) => cause,
        }),
        destinationPath: destPath,
        expectedSha256: info.digest,
        expectedSizeBytes: info.sizeBytes,
        mode: 0o600,
      });
      return format;
    }).pipe(
      mapFailures((cause) =>
        sqliteSnapshotCatalogFailure(service, "Cannot read a verified SQLite snapshot archive.", cause),
      ),
    ),
  );
};
