import type { FileHandle } from "node:fs/promises";
import { CacheError } from "@lando/sdk/errors";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { Effect } from "effect";

export interface AtomicWriteOptions {
  readonly mode?: number;
  readonly randomId?: () => string;
  readonly renameFile?: (from: string, to: string) => Promise<void>;
  readonly syncFile?: (handle: FileHandle) => Promise<void>;
}

// Durability contract: the temp file is fsynced before the rename so a power
// loss can never publish a partially written live file.
export const writeFileAtomicViaRename = async (
  path: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> => writeFileAtomic(path, content, options);

export const writeAtomicCacheFile = (
  path: string,
  content: string | Uint8Array,
): Effect.Effect<void, CacheError> =>
  Effect.tryPromise({
    try: () => writeFileAtomicViaRename(path, content, { mode: 0o600 }),
    catch: (cause) =>
      new CacheError({
        message: `Failed to atomically write cache file at ${path}.`,
        key: path,
        path,
        cause,
        remediation:
          "Clear the affected Lando cache entry under the user cache root, then re-run the command.",
      }),
  });
