import { lstatSync } from "node:fs";
import { StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import { Effect } from "effect";
import { NativeLockError, NativeLockLoader, UnsafeSentinelError, checkSentinel } from "./native-lock.ts";

/**
 * Would taking this lock contend? A shared probe detects only exclusive holders, not other probes.
 * Never join the local queue, create a sentinel, or touch its record, even on the holding fiber.
 */
export const advisoryLockContended = Effect.fnUntraced(function* (
  path: string,
  mode: "shared" | "exclusive",
) {
  const failure = (cause: unknown) =>
    new StateStoreError({
      ...(cause instanceof UnsafeSentinelError || isErrnoCode(cause, "ELOOP")
        ? { reason: "path" }
        : { reason: "lock", lockFailure: "refused" }),
      operation: "probe",
      path,
      cause,
      remediation: "Keep Lando data on a local disk and check that the lock path is private and readable.",
    });
  const load = yield* NativeLockLoader;
  const open = yield* Effect.tryPromise({ try: load, catch: failure });
  return yield* Effect.try({
    try: () => {
      const named = lstatSync(path, { throwIfNoEntry: false });
      if (named === undefined || !checkSentinel(named)) return false;
      let handle: ReturnType<typeof open>;
      try {
        handle = open(path, "probe");
      } catch (cause) {
        if (isErrnoCode(cause, "ENOENT")) return false;
        throw cause;
      }
      try {
        const attempt = handle.tryLock(mode);
        try {
          if (attempt === "interrupted") throw new NativeLockError("Advisory lock probe interrupted");
          if (handle.verifyIdentity()) return attempt === "contended";
          // POSIX releases unlink before unlocking. A different inode, unlike absence, proves nothing.
          if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return false;
          throw new NativeLockError("Advisory lock replaced during probe");
        } finally {
          if (attempt === "acquired") handle.unlock();
        }
      } finally {
        handle.close();
      }
    },
    catch: failure,
  });
});
