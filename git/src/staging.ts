import { constants } from "node:fs";
import { chmod, lstat, open, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isErrnoCode } from "@lando/sdk/errno";
import { safeFileIoError } from "@lando/sdk/errors";
import { type PrivateFileAccess, PrivateFileAccessError } from "@lando/state-store/private-file-access";
import { makeStageClaims, prepareStageDirectory } from "@lando/state-store/stage-claims";
import { Effect } from "effect";
import { GitRepositoryError } from "./repository-error.ts";

const folderFlags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

/** Read `name` as a buffer: outside Windows it need not be valid UTF-8, so the path stays bytes. */
export const childPath = (folder: string | Buffer, name: Buffer): string | Buffer =>
  process.platform === "win32"
    ? join(folder.toString(), name.toString())
    : Buffer.concat([Buffer.from(folder), Buffer.from("/"), name]);

const makeFolderWritable = async (folder: string | Buffer): Promise<void> => {
  const handle =
    process.platform === "win32"
      ? undefined
      : await open(folder, folderFlags).catch((cause: unknown) => {
          // A folder without read permission does not open, so only its path can change it.
          if (isErrnoCode(cause, "EACCES")) return undefined;
          throw cause;
        });
  await (handle === undefined ? chmod(folder, 0o700) : handle.chmod(0o700))
    .catch(() => {})
    .finally(() => handle?.close());
};

// Git writes objects read-only, and Windows refuses to delete a read-only file. Elsewhere only the folder counts.
// What this cannot change stays as it is, and the next delete reports it.
const makeDeletable = async (path: string | Buffer): Promise<void> => {
  const info = await lstat(path);
  if (info.isDirectory()) {
    await makeFolderWritable(path);
    for (const name of await readdir(path, { encoding: "buffer" }))
      await makeDeletable(childPath(path, name)).catch(() => {});
  } else if (process.platform === "win32" && info.isFile()) await chmod(path, 0o600);
};

/** Delete a folder, read-only parts included. Links are removed, not followed. */
export const removeGitFolder = async (path: string): Promise<void> => {
  const remove = () => rm(path, { recursive: true, force: true });
  await remove().catch(async () => {
    await makeDeletable(path).catch(() => {});
    await remove();
  });
};

export const gitStages = makeStageClaims(
  "Git staging entry",
  (prefix) => /^git-(?:session|bundle|patch)$/u.test(prefix),
  removeGitFolder,
);

export const prepareGitStaging = (access: PrivateFileAccess, path: string) =>
  Effect.tryPromise({
    try: () => prepareStageDirectory(access, resolve(path)),
    catch: (cause) => {
      const { message, remediation } = safeFileIoError(
        "stage",
        path,
        cause,
        cause instanceof PrivateFileAccessError ? "not-private" : undefined,
      );
      return new GitRepositoryError({ reason: "git-failed", message, remediation });
    },
  });
