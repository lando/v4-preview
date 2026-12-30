import { chmod, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isErrnoCode } from "@lando/sdk/errno";
import { safeFileIoError } from "@lando/sdk/errors";
import { type PrivateFileAccess, PrivateFileAccessError } from "@lando/state-store/private-file-access";
import { makeStageClaims, prepareStageDirectory } from "@lando/state-store/stage-claims";
import { Effect } from "effect";
import { GitRepositoryError } from "./repository-error.ts";

// Git writes objects read-only, and Windows refuses to delete a read-only file.
const makeWritable = async (directory: string): Promise<void> => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await makeWritable(path);
    else if (entry.isFile()) await chmod(path, 0o600);
  }
};

/** Delete a folder that can hold a Git repository. Links are removed, not followed. */
export const removeGitFolder = async (path: string): Promise<void> => {
  try {
    if (process.platform === "win32") await makeWritable(path);
  } catch (cause) {
    // Another process can finish the same cleanup first.
    if (!isErrnoCode(cause, "ENOENT")) throw cause;
  }
  await rm(path, { recursive: true, force: true });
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
