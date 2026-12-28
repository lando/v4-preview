import { lstatSync } from "node:fs";
import { StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import { Effect, Option } from "effect";
import {
  NativeLockError,
  type NativeLockHandle,
  NativeLockLoader,
  UnsafeSentinelError,
  checkSentinel,
} from "./native-lock.ts";

type ProbeResult = "absent" | "contended" | NativeLockHandle;

const releaseProbe = (handle: NativeLockHandle, locked: boolean) => {
  try {
    if (locked) handle.unlock();
  } finally {
    handle.close();
  }
};

const withLockProbe = Effect.fnUntraced(function* <A, E, R>(
  path: string,
  mode: "shared" | "exclusive",
  use: (result: ProbeResult) => Effect.Effect<A, E, R>,
) {
  const failure = (cause: unknown) =>
    new StateStoreError({
      reason: cause instanceof UnsafeSentinelError || isErrnoCode(cause, "ELOOP") ? "path" : "lock",
      operation: "probe",
      path,
      cause,
      remediation: "Keep Lando data on a local disk and check that the lock path is private and readable.",
    });
  const load = yield* NativeLockLoader;
  const open = yield* Effect.tryPromise({ try: load, catch: failure });
  return yield* Effect.acquireUseRelease(
    Effect.try({
      try: (): ProbeResult => {
        const named = lstatSync(path, { throwIfNoEntry: false });
        if (named === undefined || !checkSentinel(named)) return "absent";
        let handle: NativeLockHandle;
        try {
          handle = open(path, "probe");
        } catch (cause) {
          if (isErrnoCode(cause, "ENOENT")) return "absent";
          throw cause;
        }
        let locked = false;
        let retained = false;
        try {
          const attempt = handle.tryLock(mode);
          locked = attempt === "acquired";
          if (attempt === "interrupted") throw new NativeLockError("Advisory lock probe interrupted");
          if (!handle.verifyIdentity()) {
            // POSIX releases unlink before unlocking. A different inode, unlike absence, proves nothing.
            if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return "absent";
            throw new NativeLockError("Advisory lock replaced during probe");
          }
          if (attempt === "contended") return "contended";
          retained = true;
          return handle;
        } finally {
          if (!retained) releaseProbe(handle, locked);
        }
      },
      catch: failure,
    }),
    use,
    (result) =>
      typeof result === "string"
        ? Effect.void
        : Effect.try({ try: () => releaseProbe(result, true), catch: failure }),
  );
});

/**
 * Would taking this lock contend? A shared probe detects only exclusive holders, not other probes.
 * Never join the local queue, create a sentinel, or touch its record, even on the holding fiber.
 */
export const advisoryLockContended = (path: string, mode: "shared" | "exclusive") =>
  withLockProbe(path, mode, (result) => Effect.succeed(result === "contended"));

/** Run a body under an existing shared lock, or return None without waiting if absent or contended. */
export const tryWithExistingSharedLock = <A, E, R>(
  path: string,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<Option.Option<A>, StateStoreError | E, R> =>
  withLockProbe(path, "shared", (result) =>
    typeof result === "string" ? Effect.succeed(Option.none<A>()) : Effect.map(body, Option.some),
  );
