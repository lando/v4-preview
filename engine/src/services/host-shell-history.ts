import { mkdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Schema } from "effect";
import { CORE_VERSION } from "../version.ts";

export const DEFAULT_SHELL_HISTORY_LIMIT = 1000;

const HistorySchema = Schema.Array(Schema.String);

// StateStore path-root containment realpath-checks the root. Create the per-app
// history directory first so a brand-new cache path is not rejected as outside itself.
const ensureHistoryRoot = (path: string): Effect.Effect<void, StateStoreError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o755 });
    },
    catch: (cause) =>
      new StateStoreError({
        reason: "io",
        operation: "open",
        path,
        cause,
        remediation: "Ensure the shell history directory is writable.",
      }),
  });

const historyBucket = (path: string, limit: number, privateFileAccess: PrivateFileAccess) =>
  ensureHistoryRoot(path).pipe(
    Effect.flatMap(() =>
      makeStateStore({ privateFileAccess, writer: CORE_VERSION }).open({
        root: { path: AbsolutePath.make(dirname(path)) },
        key: basename(path),
        schema: HistorySchema,
        version: 1,
        mode: 0o600,
        lock: "advisory",
        onCorrupt: "fail",
        default: [],
        codec: {
          encode: (lines) => (lines.length === 0 ? "" : `${lines.join("\n")}\n`),
          decode: (raw) => {
            if (limit <= 0) return [];
            return new TextDecoder()
              .decode(raw)
              .split("\n")
              .filter((line) => line.length > 0)
              .slice(-limit);
          },
        },
      }),
    ),
  );

export const readShellHistory = async (
  path: string,
  limit: number,
  privateFileAccess: PrivateFileAccess,
): Promise<ReadonlyArray<string>> =>
  Effect.runPromise(
    historyBucket(path, limit, privateFileAccess).pipe(
      Effect.flatMap((bucket) => bucket.get),
      Effect.map((lines) => lines ?? []),
    ),
  );

export const appendShellHistory = async (
  path: string,
  line: string,
  limit: number,
  privateFileAccess: PrivateFileAccess,
): Promise<void> => {
  await Effect.runPromise(
    historyBucket(path, limit, privateFileAccess).pipe(
      Effect.flatMap((bucket) =>
        bucket.update((current) => (limit <= 0 ? [] : [...(current ?? []), line].slice(-limit))),
      ),
    ),
  );
};
