import * as fs from "node:fs/promises";
import * as git from "isomorphic-git";

// isomorphic-git creates parent directories itself using single-level mkdir.
type CheckoutFilesystem = Pick<
  typeof fs,
  "readFile" | "writeFile" | "rmdir" | "unlink" | "stat" | "lstat" | "readdir" | "readlink" | "symlink" | "rm"
> & { mkdir: (path: string) => Promise<void> };

/**
 * Checkout's non-blocking mode settles each batch before reporting progress. Other phases
 * report progress from concurrent operations, so a rejected callback can return before
 * sibling filesystem operations finish. Close the client's admission gate and drain those
 * operations before the caller can remove staging.
 */
export const checkoutGit = async (
  dir: string,
  ref: string,
  signal?: AbortSignal,
  filesystem: CheckoutFilesystem = fs,
): Promise<void> => {
  signal?.throwIfAborted();
  const pending = new Set<Promise<unknown>>();
  let closed = false;
  const track =
    <Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>) =>
    async (...args: Args): Promise<Result> => {
      if (closed) {
        signal?.throwIfAborted();
        throw new Error("Git checkout has ended");
      }
      const result = operation(...args);
      pending.add(result);
      try {
        return await result;
      } finally {
        pending.delete(result);
      }
    };
  const filesystemClient = {
    promises: {
      readFile: track(filesystem.readFile),
      writeFile: track(filesystem.writeFile),
      mkdir: track(filesystem.mkdir),
      rmdir: track(filesystem.rmdir),
      unlink: track(filesystem.unlink),
      stat: track(filesystem.stat),
      lstat: track(filesystem.lstat),
      readdir: track(filesystem.readdir),
      readlink: track(filesystem.readlink),
      symlink: track(filesystem.symlink),
      rm: track(filesystem.rm),
    },
  };
  try {
    await git.checkout({
      fs: filesystemClient,
      dir,
      ref,
      force: true,
      nonBlocking: true,
      batchSize: 32,
      onProgress: () => {
        if (signal?.aborted) {
          closed = true;
          signal.throwIfAborted();
        }
      },
    });
    signal?.throwIfAborted();
  } finally {
    closed = true;
    await Promise.allSettled(pending);
  }
};
