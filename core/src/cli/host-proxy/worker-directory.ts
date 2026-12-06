import { statSync } from "node:fs";
import { Effect } from "effect";

/** Only a confirmed missing path counts; a transient stat error (ESTALE, EIO, EACCES) proves nothing. */
const directoryAbsent = (directory: string): boolean => {
  try {
    return !statSync(directory).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
};

/** Calls `onLoss` once the app directory has been missing from its path for several polls in a row. */
export const watchWorkerDirectory = (
  directory: string,
  onLoss: () => void,
  // A path that is briefly missing (an rsync-style deploy, `rm -rf && git clone`) must not end the session.
  { intervalMs = 1_000, missingPolls = 3 } = {},
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let missing = 0;
      // Stat the path, not an inode, so moving an ancestor also counts.
      const timer = setInterval(() => {
        missing = directoryAbsent(directory) ? missing + 1 : 0;
        if (missing >= missingPolls) onLoss();
      }, intervalMs);
      timer.unref();
      return timer;
    }),
    (timer) => Effect.sync(() => clearInterval(timer)),
  );
