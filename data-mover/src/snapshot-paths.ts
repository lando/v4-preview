import { lstat, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { type LandoPaths, isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { DataTransferError, StateStoreError, errnoCode } from "@lando/sdk/errors";
import { AbsolutePath, type SnapshotHandle, type SnapshotInfo } from "@lando/sdk/schema";
import { resolveStatePath } from "@lando/state-store/paths";
import { Effect } from "effect";

export const ownerDirectoryPattern = /^[0-9a-f]{64}$/u;
const segmentPattern = /^[^/\\\0:]+$/u;

const sqliteStorePattern = /^sqlite-[0-9a-f]{32}$/u;

/** The store a SQLite file's snapshots live under, beside the volume stores of the same owner. */
export const sqliteSnapshotStore = (path: string): string => `sqlite-${sha256Hex(path).slice(0, 32)}`;

/** True for every SQLite store, and for a volume that happens to carry such a name. */
export const isSqliteSnapshotStore = (store: string): boolean => sqliteStorePattern.test(store);

export type SnapshotAddress = Pick<SnapshotHandle, "ownerKey" | "id"> & {
  readonly store: Pick<SnapshotHandle["store"], "store">;
};

const SNAPSHOT_STORE_REMEDIATION = "Inspect the Lando snapshot store under the configured userDataRoot.";

/** Map a store failure; keep upgrade remediation when the envelope is newer than this Lando. */
export const stateFailure = (operation: string, cause: unknown): DataTransferError =>
  new DataTransferError({
    message: `Snapshot store ${operation} failed.`,
    operation,
    cause,
    remediation:
      cause instanceof StateStoreError && cause.reason === "newer-version"
        ? cause.remediation
        : SNAPSHOT_STORE_REMEDIATION,
  });

export const requireSafeSegment = (segment: string) =>
  segment !== "." && segment !== ".." && segmentPattern.test(segment)
    ? Effect.void
    : Effect.fail(stateFailure("validate-path", `Unsafe snapshot path segment: ${JSON.stringify(segment)}`));

export const requireOwnerKey = (key: string) =>
  ownerDirectoryPattern.test(key)
    ? Effect.void
    : Effect.fail(stateFailure("validate-path", "Snapshot owner key must be 64 lowercase hex characters."));

// Only absence permits walking up: permissions and dangling/looping symlinks must not bypass containment.
const canonicalPath = async (path: string): Promise<string> => {
  try {
    return await realpath(path);
  } catch (cause) {
    if (errnoCode(cause) !== "ENOENT" || dirname(path) === path) throw cause;
    const entry = await lstat(path).catch((error: unknown) => {
      if (errnoCode(error) === "ENOENT") return undefined;
      throw error;
    });
    if (entry?.isSymbolicLink()) throw stateFailure("validate-path", "Dangling snapshot symlink.");
    const parent = dirname(path);
    return join(await canonicalPath(parent), relative(parent, path));
  }
};

export const containedCatalogPath = Effect.fnUntraced(function* (
  directory: string,
  segments: readonly string[],
) {
  yield* Effect.forEach(segments, requireSafeSegment);
  return yield* Effect.tryPromise({
    try: async () => {
      const root = await canonicalPath(resolve(directory));
      const path = join(root, ...segments);
      const canonical = await canonicalPath(path);
      if (!isPathWithin(root, canonical)) throw stateFailure("validate-path", path);
      return path;
    },
    catch: (cause) => stateFailure("validate-path", cause),
  });
});

export const containedSnapshotPath = (paths: Pick<LandoPaths, "snapshotsDir">, segments: readonly string[]) =>
  containedCatalogPath(paths.snapshotsDir, segments);

export const snapshotStoreIdentity = ({ paths }: { readonly paths: LandoPaths }) =>
  resolveStatePath(
    { path: AbsolutePath.make(paths.snapshotsDir) },
    undefined,
    "snapshot-identity",
    "canonicalize",
  ).pipe(
    Effect.map(({ rootReal }) => sha256Hex(rootReal)),
    mapFailures((cause) => stateFailure("canonicalize", cause)),
  );

export const snapshotPaths = Effect.fn("DataMover.snapshotPaths")(function* (
  paths: Pick<LandoPaths, "snapshotsDir">,
  handle: SnapshotAddress,
) {
  yield* requireOwnerKey(handle.ownerKey);
  yield* requireSafeSegment(handle.id);
  yield* requireSafeSegment(handle.store.store);
  const owner = yield* containedSnapshotPath(paths, [handle.ownerKey]);
  const store = yield* containedSnapshotPath(paths, [handle.ownerKey, handle.store.store]);
  const sidecar = yield* containedSnapshotPath(paths, [
    handle.ownerKey,
    handle.store.store,
    `${handle.id}.json`,
  ]);
  return { owner, store, sidecar };
});

export const snapshotArchivePath = Effect.fn("DataMover.snapshotArchivePath")(function* (
  paths: Pick<LandoPaths, "snapshotsDir">,
  info: Pick<SnapshotInfo, "owner" | "store" | "id" | "format">,
) {
  yield* snapshotPaths(paths, { ownerKey: info.owner.ownerKey, store: info.store, id: info.id });
  return yield* containedSnapshotPath(paths, [
    info.owner.ownerKey,
    info.store.store,
    `${info.id}.${info.format ?? "tar"}`,
  ]);
});
