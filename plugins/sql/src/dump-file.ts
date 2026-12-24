import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { HostReadScope } from "@lando/data-mover/host-read";
import { stageVerifiedStream } from "@lando/data-mover/staged-stream";
import {
  type CommandStdioError,
  SqlDumpCompressionError,
  SqlDumpIncompatibleError,
  SqlDumpNotFoundError,
  errnoCode,
} from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import type { ServiceTransferTarget } from "@lando/sdk/services";
import { mapVerifiedStreamFailures } from "@lando/sdk/verified-stream";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, Stream } from "effect";

import type { SqlMover } from "./actions.ts";
import type { DumpCompression } from "./compression.ts";
import { type DumpAdjuster, adjustDumpStream } from "./dump-adjustments.ts";
import { type DumpCompletenessRule, trackDumpCompleteness } from "./dump-completeness.ts";
import { openDumpSource } from "./dump-source.ts";
import { dumpTransferError } from "./dump-transfer-error.ts";

type DumpMiss = "missing" | "unreadable" | "directory";

const dumpMissKind = (cause: unknown): DumpMiss => {
  const code = errnoCode(cause);
  if (code === "EACCES" || code === "EPERM") return "unreadable";
  return "missing";
};

const dumpNotFound = (path: string, appRoot: string, kind: DumpMiss): SqlDumpNotFoundError => {
  const message =
    kind === "unreadable"
      ? `Dump file is not readable: ${path}`
      : kind === "directory"
        ? `Dump path is a directory, not a file: ${path}`
        : `Dump file not found: ${path}`;
  return new SqlDumpNotFoundError({
    message,
    path,
    appRoot,
    remediation: `Check the path. Relative paths resolve from the current directory when inside the app, otherwise from the app root (${appRoot}).`,
  });
};

/** Cheap existence and permission checks, so a bad path fails before the count probe and prompt. */
export const ensureDumpFile = (path: string, appRoot: string): Effect.Effect<void, SqlDumpNotFoundError> =>
  Effect.tryPromise({
    try: async () => {
      const info = await stat(path);
      if (info.isDirectory()) throw dumpNotFound(path, appRoot, "directory");
      // `stat` succeeds on a file the current user cannot open.
      await access(path, constants.R_OK);
    },
    catch: (cause) =>
      cause instanceof SqlDumpNotFoundError ? cause : dumpNotFound(path, appRoot, dumpMissKind(cause)),
  });

const decompressError = (label: string, compression: Exclude<DumpCompression, "none">, cause: unknown) =>
  new SqlDumpCompressionError({
    message: `Failed to decompress dump: ${label}`,
    path: label,
    compression,
    operation: "decompress",
    cause,
    remediation: `The ${compression} data is corrupt or cut short. Recreate the dump, then retry the import.`,
  });

type ImportDumpInput = {
  readonly file: string;
  readonly stdin?: Stream.Stream<Uint8Array, CommandStdioError>;
};

/**
 * Opens an import or seed dump as plaintext: detects gzip or zstd from its bytes and decompresses,
 * then applies the target family's adjuster. `requireComplete` judges the bytes read so far, so run
 * it once the plaintext has been read to its end. The file itself is never changed.
 */
const openPlaintextDump = Effect.fnUntraced(function* (
  input: ImportDumpInput & {
    readonly completeness: DumpCompletenessRule | undefined;
    readonly adjuster?: DumpAdjuster | undefined;
  },
) {
  const fromStdin = input.stdin !== undefined;
  const label = fromStdin ? "stdin" : input.file;
  const tracker = trackDumpCompleteness(input.completeness);
  // The scope owns the source reader: interruption at any point, even mid-peek, waits for the
  // source to cancel (closing the file or releasing stdin) before the import moves on.
  const { compression, body, stream, readFailure } = yield* openDumpSource(input);
  const plaintext =
    compression === "none"
      ? body
      : yield* Effect.try({
          try: () => body.pipeThrough(new DecompressionStream(compression)),
          catch: (cause) => decompressError(label, compression, cause),
        });
  const adjuster = input.adjuster;
  const adjusted = adjuster === undefined ? plaintext : plaintext.pipeThrough(adjustDumpStream(adjuster));
  return {
    // Only a plain file can be used where it is.
    authored: compression === "none" && !fromStdin,
    plaintext: stream(adjusted, (cause) => {
      if (cause instanceof SqlDumpIncompatibleError) return cause;
      return compression === "none" ? readFailure(cause) : decompressError(label, compression, cause);
    }).pipe(Stream.tap((chunk) => Effect.sync(() => tracker.push(chunk)))),
    requireComplete: Effect.suspend(() => tracker.requireComplete(label, fromStdin)),
  };
});

export type PreparedDumpFile = {
  /** Plaintext dump to import: the original file, or an owner-only staged copy. */
  readonly path: string;
  readonly digest: string;
};

/**
 * Prepares a dump that a helper reads from the host. A plain file is hashed where it is; stdin and
 * compressed input decompress into an owner-only file under `stagingDir` that lives until the
 * surrounding scope closes. So does a plain file with a read scope: a container could swap it for one
 * outside the scope before the helper opens it again.
 */
export const prepareDumpFile = Effect.fn("Sql.prepareDumpFile")(function* (
  input: ImportDumpInput & {
    /** Lando's transfer staging directory; dumps can be large, so not the OS temp directory. */
    readonly stagingDir: string;
    readonly privateFileAccess: PrivateFileAccess;
  },
) {
  const dump = yield* openPlaintextDump({ ...input, completeness: undefined });
  if (dump.authored && (yield* HostReadScope) === undefined) {
    const hash = new Bun.CryptoHasher("sha256");
    yield* Stream.runForEach(dump.plaintext, (chunk) => Effect.sync(() => hash.update(chunk)));
    yield* dump.requireComplete;
    return { path: input.file, digest: hash.digest("hex") } satisfies PreparedDumpFile;
  }
  const staged = yield* stageVerifiedStream({
    body: dump.plaintext,
    transferStagingDir: input.stagingDir,
    prefix: "sql-dump",
    privateFileAccess: input.privateFileAccess,
  }).pipe(mapVerifiedStreamFailures((error) => dumpTransferError("persist", input.stagingDir, error)));
  yield* dump.requireComplete;
  return { path: staged.path, digest: staged.verified.sha256 } satisfies PreparedDumpFile;
});

/**
 * Prepares a dump for a database server: the whole dump is read, adjusted, checked for completeness,
 * and held once by the data mover, ready to deliver to `to` after the caller's snapshot or claim.
 */
export const prepareServiceDump = Effect.fn("Sql.prepareServiceDump")(function* (
  mover: Pick<SqlMover, "prepareServiceTransfer">,
  input: ImportDumpInput & {
    readonly completeness: DumpCompletenessRule | undefined;
    readonly adjuster?: DumpAdjuster | undefined;
    readonly to: ServiceTransferTarget;
  },
) {
  const dump = yield* openPlaintextDump(input);
  const transfer = yield* mover.prepareServiceTransfer({
    from:
      input.stdin === undefined
        ? { _tag: "hostPath", path: AbsolutePath.make(input.file), trusted: true }
        : { _tag: "stream" },
    body: dump.plaintext,
    to: input.to,
    overwrite: true,
  });
  yield* dump.requireComplete;
  return {
    transfer,
    adjustments: input.adjuster?.adjustments() ?? [],
    stopped: input.adjuster?.stopped(),
  };
});
