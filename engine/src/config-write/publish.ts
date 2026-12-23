import { stat } from "node:fs/promises";
import { mapFailures } from "@lando/sdk/command-result";
import { isErrnoCode } from "@lando/sdk/errors";
import { AtomicCommitAborted, writeFileAtomicScoped } from "@lando/state-store/atomic";
import { Effect, Semaphore } from "effect";

/** The bytes a config writer read, or `undefined` when no file was readable there. */
export type ConfigSnapshot = Uint8Array | undefined;

export const readConfigSnapshotBytes = (file: string): Promise<ConfigSnapshot> =>
  Bun.file(file)
    .bytes()
    .catch((cause: unknown) => {
      if (isErrnoCode(cause, "ENOENT")) return undefined;
      throw cause;
    });

export const configSnapshotText = (snapshot: ConfigSnapshot): string => new TextDecoder().decode(snapshot);

export const configSnapshotsMatch = (expected: ConfigSnapshot, current: ConfigSnapshot): boolean =>
  expected === undefined
    ? current === undefined
    : current !== undefined && Buffer.compare(expected, current) === 0;

// Fibers that share an inherited lock would otherwise interleave their compare and rename.
const publication = Semaphore.makeUnsafe(1);

// Renaming a stage over a file would otherwise swap its permissions for the umask's, which can
// open an owner-only file to other users. Windows keeps access rules in ACLs, not mode bits.
const replacedMode = async (file: string, snapshot: ConfigSnapshot): Promise<number | undefined> => {
  if (snapshot === undefined || process.platform === "win32") return undefined;
  const info = await stat(file).catch((cause: unknown) => {
    throw isErrnoCode(cause, "ENOENT") ? new AtomicCommitAborted() : cause;
  });
  return info.mode & 0o777;
};

/**
 * Publish `content` only while `file` still holds `snapshot`, failing with `stale()` otherwise.
 * A replaced file keeps its permission bits, and changing them meanwhile is stale too. An absent
 * snapshot publishes through a no-clobber create, with bits from the umask. A writer that ignores
 * Lando's locks can still replace an existing file between the comparison and the rename.
 */
export const publishIfUnchanged = <EStale, EWrite>(options: {
  readonly file: string;
  readonly content: string;
  readonly snapshot: ConfigSnapshot;
  readonly stale: () => EStale;
  readonly writeFailure: (cause: unknown) => EWrite;
}): Effect.Effect<void, EStale | EWrite> =>
  publication.withPermit(
    Effect.tryPromise({
      try: () => replacedMode(options.file, options.snapshot),
      catch: (cause) => cause,
    }).pipe(
      Effect.flatMap((mode) =>
        writeFileAtomicScoped(options.file, options.content, {
          createOnly: options.snapshot === undefined,
          ...(mode === undefined ? {} : { mode }),
          beforeCommit: async () => {
            if (
              !configSnapshotsMatch(options.snapshot, await readConfigSnapshotBytes(options.file)) ||
              mode !== (await replacedMode(options.file, options.snapshot))
            )
              throw new AtomicCommitAborted();
          },
        }),
      ),
      Effect.scoped,
      mapFailures((cause) =>
        cause instanceof AtomicCommitAborted ? options.stale() : options.writeFailure(cause),
      ),
    ),
  );
