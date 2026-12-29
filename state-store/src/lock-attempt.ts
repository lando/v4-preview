import { ftruncateSync, lstatSync, writeSync } from "node:fs";
import { type StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import { Clock, Effect, Exit, Scope } from "effect";
import { type AdvisoryLockRecord, encodeAdvisoryLockRecord } from "./lock-record.ts";
import { type NativeLockHandle, checkSentinel, lockPathMayBeDisappearing } from "./native-lock.ts";

interface LockAttempt {
  readonly path: string;
  readonly mode: "exclusive" | "shared";
  readonly retainSentinel: boolean;
  readonly retiringParent: boolean;
  readonly owner: Omit<AdvisoryLockRecord, "createdAt" | "pid">;
}

interface SentinelAccess {
  readonly open: (path: string) => NativeLockHandle;
  readonly error: (cause: unknown) => StateStoreError;
}

interface AttemptPermissions {
  readonly enforce: () => Effect.Effect<void, StateStoreError>;
  readonly verify: () => Effect.Effect<void, StateStoreError>;
  readonly verifyContended: boolean;
}

/** Keep an acquired handle in the parent scope; close every other attempt immediately. */
export const attemptNativeLock = Effect.fnUntraced(function* (
  lock: LockAttempt,
  access: SentinelAccess,
  permissions: AttemptPermissions,
) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  let acquired = false;
  let record: "empty" | "writing" | "ready" = "empty";
  let current = false;
  let openFailure: unknown;
  const probe = Effect.gen(function* () {
    const handle = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          try {
            const named = lstatSync(lock.path, { throwIfNoEntry: false });
            if (named !== undefined && !checkSentinel(named)) return undefined;
            return access.open(lock.path);
          } catch (cause) {
            if (lock.retiringParent && lockPathMayBeDisappearing(cause)) {
              openFailure = cause;
              return undefined;
            }
            if (isErrnoCode(cause, "ENOENT")) return undefined;
            throw cause;
          }
        },
        catch: access.error,
      }),
      (held) =>
        Effect.sync(() => {
          if (held === undefined) return;
          try {
            if (acquired) {
              try {
                if (record !== "empty") held.withRecord((fd) => ftruncateSync(fd, 0));
                const preserveSentinel = lock.retainSentinel && (!held.created || record === "ready");
                if (current && lock.mode === "exclusive" && !preserveSentinel) held.unlinkIfCurrent?.();
              } finally {
                held.unlock();
              }
            }
          } finally {
            held.close();
          }
        }),
    );
    if (handle === undefined) return { kind: "replaced", openFailure } as const;
    const enforce = permissions.enforce();
    if (handle.created && handle.unlinkIfCurrent === undefined) yield* enforce;
    const createdAt = yield* Clock.currentTimeMillis;
    const result = yield* Effect.try({
      try: () => {
        const outcome = handle.tryLock(lock.mode);
        acquired = outcome === "acquired";
        if (acquired) current = handle.verifyIdentity();
        return outcome;
      },
      catch: access.error,
    });
    if (acquired && !current) return { kind: "replaced", openFailure: undefined } as const;
    if (handle.created && current && handle.unlinkIfCurrent !== undefined) yield* enforce;
    // Verify on acquisition and on the first probe; skip redundant verify retries while contended.
    if (acquired || permissions.verifyContended) yield* permissions.verify();
    if (acquired && lock.mode === "exclusive") {
      yield* Effect.try({
        try: () =>
          handle.withRecord((fd) => {
            record = "writing";
            const bytes = encodeAdvisoryLockRecord({ ...lock.owner, pid: process.pid, createdAt });
            if (writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length)
              throw new Error("Short advisory lock record write");
            ftruncateSync(fd, bytes.length);
          }),
        catch: access.error,
      });
      record = "ready";
    }
    return { kind: result };
  });
  return yield* probe.pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.onExit((exit) =>
      Exit.isSuccess(exit) && exit.value.kind === "acquired" ? Effect.void : Scope.close(scope, exit),
    ),
  );
});
