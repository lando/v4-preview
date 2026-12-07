import { mapFailures } from "@lando/sdk/command-result";
import { isErrnoCode } from "@lando/sdk/errors";
import { AtomicCommitAborted, writeFileAtomicScoped } from "@lando/state-store/atomic";
import { Effect, Semaphore } from "effect";

/** The bytes a config writer read, or `undefined` when the file was absent. */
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

/**
 * Publish `content` only while `file` still holds `snapshot`; otherwise fail with `stale()`.
 * The comparison runs after staging, immediately before the rename, and an absent snapshot
 * publishes through a no-clobber create. A writer that ignores Lando's locks can still
 * replace an existing file between that comparison and the rename.
 */
export const publishIfUnchanged = <EStale, EWrite>(options: {
  readonly file: string;
  readonly content: string;
  readonly snapshot: ConfigSnapshot;
  readonly stale: () => EStale;
  readonly writeFailure: (cause: unknown) => EWrite;
}): Effect.Effect<void, EStale | EWrite> =>
  publication.withPermit(
    Effect.scoped(
      writeFileAtomicScoped(options.file, options.content, {
        createOnly: options.snapshot === undefined,
        beforeCommit: async () => {
          if (!configSnapshotsMatch(options.snapshot, await readConfigSnapshotBytes(options.file)))
            throw new AtomicCommitAborted();
        },
      }),
    ).pipe(
      mapFailures((cause) =>
        cause instanceof AtomicCommitAborted ? options.stale() : options.writeFailure(cause),
      ),
    ),
  );
