import { rename, rm } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { isErrnoCode } from "@lando/sdk/errors";
import { syncDirectory } from "@lando/state-store/atomic";
import { realpathOrDeepestExisting } from "@lando/state-store/paths";
import { type PrivateFileAccess, PrivateFileAccessError } from "@lando/state-store/private-file-access";
import { readFileAccess } from "@lando/state-store/replaced-access";
import { Effect } from "effect";
import { type ManagedFileTransactionError, batchError, batchIO } from "./batch-error.ts";
import { bumpGeneration, openBatchJournal, removeStagingWorkspace } from "./batch-journal.ts";
import { ensurePrivateDirectory } from "./fs-directories.ts";
import { canonicalRoot, modesMatch, readVerifiedFile, resolveContainedPath, statMaybe } from "./fs-safety.ts";
import {
  PublishConflictError,
  createCompleteTempFile,
  ensureVerifiedBackup,
  managedStateDirForRoot,
  publishNoReplace,
  publishReplace,
  removeOwnedTemp,
} from "./publish.ts";

export interface PublishSingleFileRequest {
  readonly appRoot: string;
  readonly path: string;
  readonly content: string | Uint8Array;
  readonly expectedBefore?: { readonly present: false } | { readonly present: true; readonly digest: string };
  readonly secret?: boolean;
  readonly journalRoot: () => string;
  readonly privateFileAccess: PrivateFileAccess;
}

export interface PublishSingleFileResult {
  readonly path: string;
  readonly backup?: string;
}

const isPrivateWindowsFile = async (path: string, privateFileAccess: PrivateFileAccess): Promise<boolean> => {
  if (process.platform !== "win32") return false;
  try {
    await privateFileAccess.verify(path);
    return true;
  } catch (cause) {
    if (cause instanceof PrivateFileAccessError) return false;
    throw cause;
  }
};

/**
 * Fast, journal-free safe single-file update (used by `app:config:migrate`):
 * locks the canonical app root, checks active batch journals under the lock,
 * stages in an off-tree owner-only temp dir (falling back on EXDEV), verifies
 * containment + expectedBefore immediately before publish, and bumps generation.
 */
export const publishSingleFile = Effect.fn("ManagedFile.publishSingleFile")(function* (
  request: PublishSingleFileRequest,
): Effect.fn.Return<PublishSingleFileResult, ManagedFileTransactionError> {
  const root = yield* batchIO("prepare", () => canonicalRoot(request.appRoot));
  const boundary = yield* batchIO("prepare", () => realpathOrDeepestExisting(request.journalRoot()));
  const stateDir = managedStateDirForRoot(root, boundary);
  yield* batchIO("prepare", () => ensurePrivateDirectory(stateDir, boundary, true));

  const store = yield* openBatchJournal({
    root,
    userDataRoot: request.journalRoot(),
    createDirectory: true,
    phase: "prepare",
    privateFileAccess: request.privateFileAccess,
  });

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const lock = yield* store.acquireLock("prepare");

      // Check journal state UNDER the writer lock so we never write into an interrupted coupled batch.
      if ((yield* batchIO("prepare", () => statMaybe(store.path))) !== null) {
        const journal = yield* store.read;
        if (journal !== null) {
          if (journal.state === "committing") {
            return yield* Effect.fail(
              batchError("pending-transaction", "prepare", {
                path: root,
                pending: journal.entries.map((entry) => entry.path),
              }),
            );
          }
          yield* batchIO("cleanup", () => removeStagingWorkspace(journal.stagingDir, store.dir));
          yield* store.finish(lock);
        }
      }

      const tmpDir = join(stateDir, "tmp");
      yield* batchIO("prepare", async () => {
        const existingTmp = await statMaybe(tmpDir);
        if (existingTmp?.isDirectory() && !existingTmp.isSymbolicLink()) {
          await rm(tmpDir, { recursive: true, force: true });
        }
        await ensurePrivateDirectory(tmpDir, stateDir, true);
      });

      return yield* batchIO("commit", async () => {
        const { absolutePath, normalizedRelative } = await resolveContainedPath({
          root,
          relativePath: request.path,
          checkTargetRegular: true,
        });
        const before = await readVerifiedFile(absolutePath);
        if (request.expectedBefore !== undefined) {
          if (
            request.expectedBefore.present !== before.present ||
            (request.expectedBefore.present &&
              (!before.present || request.expectedBefore.digest !== before.digest))
          ) {
            throw new PublishConflictError(normalizedRelative, "File changed before single-file publish.");
          }
        }
        const afterBytes =
          typeof request.content === "string"
            ? new TextEncoder().encode(request.content)
            : new Uint8Array(request.content);
        const afterDigest = sha256Hex(afterBytes);
        const targetMode = request.secret || !before.present ? 0o600 : before.mode & 0o777;
        if (before.present && before.digest === afterDigest && modesMatch(before.mode, targetMode)) {
          return { path: normalizedRelative };
        }
        const ownerPrivate =
          request.secret === true ||
          !before.present ||
          targetMode === 0o600 ||
          (before.present && (await isPrivateWindowsFile(absolutePath, request.privateFileAccess)));

        const backup = before.present
          ? await ensureVerifiedBackup({
              root,
              relativePath: normalizedRelative,
              beforeBytes: before.bytes,
              beforeDigest: before.digest,
              privateFileAccess: request.privateFileAccess,
              tempDir: tmpDir,
              syncParent: false,
            })
          : undefined;

        const replaced =
          before.present && request.secret !== true ? await readFileAccess(absolutePath) : undefined;

        const recheckBeforePublish = async (): Promise<void> => {
          const rechecked = await resolveContainedPath({
            root,
            relativePath: request.path,
            checkTargetRegular: true,
          });
          if (rechecked.absolutePath !== absolutePath) {
            throw new PublishConflictError(normalizedRelative, "Target path changed before publish.");
          }
          const fresh = await readVerifiedFile(absolutePath);
          const unchanged =
            fresh.present === before.present &&
            (!before.present ||
              (fresh.present && fresh.digest === before.digest && modesMatch(fresh.mode, before.mode)));
          if (!unchanged) {
            throw new PublishConflictError(normalizedRelative, "Target changed concurrently before publish.");
          }
        };

        const publishFromDir = async (dir: string): Promise<"ok" | "exdev"> => {
          const temp = await createCompleteTempFile({
            directory: dir,
            prefix: `.lando-tmp.${basename(absolutePath)}`,
            bytes: afterBytes,
            mode: targetMode,
            replaced,
            ownerPrivate,
            privateFileAccess: request.privateFileAccess,
          });
          try {
            await recheckBeforePublish();
            if (!before.present) {
              await publishNoReplace(temp, absolutePath);
              return "ok";
            }
            await rename(temp.path, absolutePath);
            return "ok";
          } catch (cause) {
            await removeOwnedTemp(temp);
            if (before.present && isErrnoCode(cause, "EXDEV")) return "exdev";
            throw cause;
          }
        };

        if ((await publishFromDir(tmpDir)) === "exdev") {
          const localTemp = await createCompleteTempFile({
            directory: dirname(absolutePath),
            prefix: `.lando-tmp.${basename(absolutePath)}`,
            bytes: afterBytes,
            mode: targetMode,
            replaced,
            ownerPrivate,
            privateFileAccess: request.privateFileAccess,
          });
          await recheckBeforePublish();
          if (!before.present) {
            await publishNoReplace(localTemp, absolutePath);
          } else {
            await publishReplace(localTemp, absolutePath);
          }
        }
        await syncDirectory(dirname(absolutePath));
        await bumpGeneration(stateDir);
        await rm(tmpDir, { recursive: true, force: true }).catch((cause: unknown) => {
          if (!isErrnoCode(cause, "ENOENT")) return;
        });
        return {
          path: relative(root, absolutePath),
          ...(backup === undefined ? {} : { backup }),
        };
      });
    }),
  ).pipe(
    Effect.catchTag("ManagedFileTransactionError", (error) =>
      error.reason === "conflict" && error.conflicting === undefined
        ? Effect.fail(batchError("conflict", error.phase, { path: error.path, conflicting: [error.path] }))
        : Effect.fail(error),
    ),
  );
});
