import { randomUUID } from "node:crypto";
import { ftruncateSync, lstatSync, writeSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import type { StateLockOptions } from "@lando/sdk/services";
import { Clock, Effect, Exit, Option, Scope } from "effect";
import { lockGate } from "./lock-gate.ts";
import { LockHolder } from "./lock-holder.ts";
import { type AdvisoryLockRecord, encodeAdvisoryLockRecord, peekAdvisoryLockRecord } from "./lock-record.ts";
import { makeLockReentryGuard } from "./lock-reentry.ts";
import { describeLockHolder, holderDetails, lockWaitBudget, makeLockWait } from "./lock-wait.ts";
import {
  NativeLockLoader,
  UnsafeSentinelError,
  checkSentinel,
  lockPathMayBeDisappearing,
} from "./native-lock.ts";
import { ADVISORY_LOCK_SUFFIX } from "./path-resolution.ts";
import type { PrivateFileAccess } from "./private-file-access.ts";
// TEMPORARY value-file diagnostic (see privateFileDebug in private-file-worker.ts).
import { privateFileDebug } from "./private-file-worker.ts";

export { LockHolder } from "./lock-holder.ts";
export {
  type AdvisoryLockRecord,
  MAX_ADVISORY_LOCK_RECORD_BYTES,
  encodeAdvisoryLockRecord,
  peekAdvisoryLockRecord,
} from "./lock-record.ts";
export { lockTimeout, lockWaitBudget, resolveOperationLockTimeoutMs } from "./lock-wait.ts";
export { NativeLockError, UnsafeSentinelError } from "./native-lock.ts";
export { ADVISORY_LOCK_SUFFIX } from "./path-resolution.ts";

const enter = makeLockReentryGuard();

interface NativeLockOptions extends StateLockOptions {
  readonly privateFileAccess: PrivateFileAccess;
  readonly refuseOnContention?: (record: AdvisoryLockRecord) => Effect.Effect<boolean>;
  /** The lock stands for a whole app, so a waiter waits for its command to finish. */
  readonly appLock?: boolean;
  /** Its owner may remove the parent when it releases the sentinel. */
  readonly retiringParent?: true;
}

type LockLocation = { readonly path: string; readonly kind: "sentinel" | "target" };

const reopenDuringRetirement = async <A>(action: () => Promise<A>, allowRetry: boolean): Promise<A> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (cause) {
      if (!allowRetry || attempt >= 3 || !lockPathMayBeDisappearing(cause)) throw cause;
      await Bun.sleep(5);
    }
  }
};

const acquire = Effect.fnUntraced(function* (
  location: LockLocation,
  operation: string,
  options: NativeLockOptions,
) {
  const sentinel = location.kind === "sentinel" ? location.path : `${location.path}${ADVISORY_LOCK_SUFFIX}`;
  const resource = (
    options.resource ?? `Lando state file ${basename(location.path, ADVISORY_LOCK_SUFFIX)}`
  ).slice(0, 512);
  const timeoutMs = lockWaitBudget(options);
  const mode = options.mode ?? "exclusive";
  const error = (path: string, cause: unknown) => {
    const defect =
      cause instanceof UnsafeSentinelError
        ? cause.message
        : isErrnoCode(cause, "ELOOP")
          ? "a symbolic link or part of a symbolic link loop"
          : undefined;
    return new StateStoreError({
      reason: defect === undefined ? "lock" : "path",
      operation,
      path,
      cause,
      message:
        defect !== undefined
          ? `Unsafe advisory lock path ${path}: ${defect}.`
          : `Could not lock ${resource}.`,
      remediation:
        defect === undefined
          ? "Keep Lando data roots on a local disk and check that the lock directory is private and writable."
          : `Lock path ${path} is ${defect}, so Lando cannot use it. Make sure no Lando command is running, remove ${path}, and retry.`,
    });
  };
  const lockPath = yield* Effect.tryPromise({
    try: async () => {
      if (location.kind === "target") {
        // Resolve the target, never the sentinel itself: symlink sentinels must still be rejected.
        try {
          return `${await realpath(location.path)}${ADVISORY_LOCK_SUFFIX}`;
        } catch (cause) {
          if (!isErrnoCode(cause, "ENOENT")) throw cause;
        }
      }
      const parent = dirname(sentinel);
      return reopenDuringRetirement(async () => {
        await mkdir(parent, { recursive: true, mode: 0o755 });
        return join(await realpath(parent), basename(sentinel));
      }, options.retiringParent === true);
    },
    catch: (cause) => error(isErrnoCode(cause, "ELOOP") ? dirname(sentinel) : sentinel, cause),
  });
  if (options.retiringParent !== true) yield* enter(lockPath);
  const load = yield* NativeLockLoader;
  const openNative = yield* Effect.tryPromise({ try: load, catch: (cause) => error(lockPath, cause) });
  const start = yield* Clock.monotonicTimeNanos;
  const deadline = start + BigInt(timeoutMs) * 1_000_000n;
  const outer = yield* Effect.scope;
  const holder = yield* LockHolder;
  const wait = yield* makeLockWait(
    {
      path: lockPath,
      operation,
      resource,
      timeoutMs,
      wait: options.wait ?? "brief",
      subject: options.appLock === true ? "app" : "resource",
    },
    deadline,
  );
  const ticket = yield* lockGate.enqueue(lockPath, mode);
  if (!ticket.granted) {
    const gateStart = yield* Clock.monotonicTimeNanos;
    while (!ticket.granted) {
      const setupBudgetMs = wait.remainingSetupBudgetMs();
      if (timeoutMs > 0 && setupBudgetMs > 0 && lockGate.isSetupActive(lockPath)) {
        const beforeSetup = yield* Clock.monotonicTimeNanos;
        const event = yield* lockGate.awaitNext(lockPath, ticket, "setup-done", setupBudgetMs);
        const afterSetup = yield* Clock.monotonicTimeNanos;
        if (afterSetup > beforeSetup) wait.excludeSetup(afterSetup - beforeSetup);
        if (Option.isSome(event) && event.value === "granted") break;
        continue;
      }
      if ((yield* wait.remaining) <= 0) {
        wait.recordPhase("gate", (yield* Clock.monotonicTimeNanos) - gateStart);
        return yield* wait.timeout("in-process-gate");
      }
      yield* wait.onContention();
      const delay = yield* wait.untilNextWake;
      if (delay <= 0) continue;
      const event = yield* lockGate.awaitNext(
        lockPath,
        ticket,
        timeoutMs > 0 && wait.remainingSetupBudgetMs() > 0 ? "setup-start" : "grant-only",
        delay,
      );
      if (Option.isSome(event) && event.value === "granted") break;
    }
    wait.recordPhase("gate", (yield* Clock.monotonicTimeNanos) - gateStart);
  }

  // TEMPORARY value-file diagnostic (see privateFileDebug).
  privateFileDebug("lock-acquire-start", `operation=${operation} wait=${options.wait ?? "brief"}`);
  if (timeoutMs > 0 && (yield* wait.remaining) <= 0) return yield* wait.timeout("kernel-lock");
  const token = randomUUID();
  let contentionObserved = false;
  let initialEnforceTracked = false;
  let initialVerifyTracked = false;
  let openFailure: unknown;
  const runPermissionStep = (phase: "enforce" | "verify", fn: () => Promise<void>) => {
    const firstForPhase = phase === "enforce" ? !initialEnforceTracked : !initialVerifyTracked;
    const countAsSetup = !contentionObserved && firstForPhase && wait.remainingSetupBudgetMs() > 0;
    if (phase === "enforce") initialEnforceTracked = true;
    else initialVerifyTracked = true;
    const step = Effect.gen(function* () {
      const before = yield* Clock.monotonicTimeNanos;
      return yield* Effect.tryPromise({
        try: fn,
        catch: (cause) => error(lockPath, cause),
      }).pipe(
        Effect.ensuring(
          Effect.map(Clock.monotonicTimeNanos, (after) => {
            const elapsed = after > before ? after - before : 0n;
            wait.recordPhase(phase, elapsed);
            if (countAsSetup && timeoutMs > 0) wait.excludeSetup(elapsed);
          }),
        ),
      );
    });
    return countAsSetup ? lockGate.trackSetup(lockPath, step) : step;
  };

  const attempt = Effect.fnUntraced(function* () {
    const scope = yield* Scope.fork(outer);
    let acquired = false;
    let recordStarted = false;
    let current = false;
    const probe = Effect.gen(function* () {
      const handle = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            try {
              const named = lstatSync(lockPath, { throwIfNoEntry: false });
              if (named !== undefined && !checkSentinel(named)) return undefined;
              return openNative(lockPath);
            } catch (cause) {
              if (options.retiringParent === true && lockPathMayBeDisappearing(cause)) {
                openFailure = cause;
                return undefined;
              }
              if (isErrnoCode(cause, "ENOENT")) return undefined;
              throw cause;
            }
          },
          catch: (cause) => error(lockPath, cause),
        }),
        (held) =>
          Effect.sync(() => {
            if (held === undefined) return;
            try {
              if (acquired) {
                try {
                  if (recordStarted) held.withRecord((fd) => ftruncateSync(fd, 0));
                  if (current && mode === "exclusive") held.unlinkIfCurrent?.();
                } finally {
                  held.unlock();
                }
              }
            } finally {
              held.close();
            }
          }),
      );
      if (handle === undefined) return "replaced" as const;
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug("lock-probe-open", `operation=${operation} created=${handle.created ? "yes" : "no"}`);
      const enforce = runPermissionStep("enforce", async () => {
        // TEMPORARY value-file diagnostic (see privateFileDebug).
        privateFileDebug("lock-enforce-start", `operation=${operation}`);
        await options.privateFileAccess.enforce(lockPath);
        privateFileDebug("lock-enforce-end", `operation=${operation}`);
      });
      if (handle.created && handle.unlinkIfCurrent === undefined) yield* enforce;
      const createdAt = yield* Clock.currentTimeMillis;
      const result = yield* Effect.try({
        try: () => {
          const outcome = handle.tryLock(mode);
          acquired = outcome === "acquired";
          if (acquired) current = handle.verifyIdentity();
          // TEMPORARY value-file diagnostic (see privateFileDebug).
          privateFileDebug(
            "lock-trylock",
            `operation=${operation} outcome=${outcome} current=${current ? "yes" : "no"}`,
          );
          return outcome;
        },
        catch: (cause) => error(lockPath, cause),
      });
      if (acquired && !current) return "replaced" as const;
      if (handle.created && current && handle.unlinkIfCurrent !== undefined) yield* enforce;
      // Verify on acquisition and on the first probe; skip redundant verify retries while contended.
      if (acquired || !contentionObserved) {
        // TEMPORARY value-file diagnostic (see privateFileDebug).
        privateFileDebug("lock-verify-start", `operation=${operation}`);
        yield* runPermissionStep("verify", () => options.privateFileAccess.verify(lockPath));
        privateFileDebug("lock-verify-end", `operation=${operation}`);
      }
      if (acquired && mode === "exclusive")
        yield* Effect.try({
          try: () =>
            handle.withRecord((fd) => {
              recordStarted = true;
              const bytes = encodeAdvisoryLockRecord({
                token,
                pid: process.pid,
                createdAt,
                resource,
                ...(holder.command === undefined ? {} : { command: holder.command }),
                ...(holder.app === undefined ? {} : { app: holder.app }),
              });
              if (writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length)
                throw new Error("Short advisory lock record write");
              ftruncateSync(fd, bytes.length);
            }),
          catch: (cause) => error(lockPath, cause),
        });
      return result;
    });
    return yield* probe.pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && exit.value === "acquired" ? Effect.void : Scope.close(scope, exit),
      ),
    );
  });

  // Brief holds are millisecond-scale; a 250ms sleep burns 1/8 of their budget.
  // Operation holds can last minutes, so keep their lower steady-state poll rate.
  const maxDelay = options.wait === "operation" ? 250 : 20;
  let delay = 5;
  let reopenAttempts = 0;
  while (true) {
    openFailure = undefined;
    const outcome = yield* attempt();
    if (outcome === "acquired") {
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug("lock-acquired", `operation=${operation}`);
      return { token };
    }
    if (outcome === "replaced" && options.retiringParent === true) {
      // Losing the name is not contention and must not spend the one kernel
      // attempt of an exclusive caller that has not yet reached the lock.
      if (reopenAttempts++ >= 3) return yield* error(lockPath, openFailure);
      yield* Effect.tryPromise({
        try: () =>
          reopenDuringRetirement(() => mkdir(dirname(lockPath), { recursive: true, mode: 0o755 }), true),
        catch: (cause) => error(lockPath, cause),
      });
      yield* Effect.sleep(5);
      continue;
    }
    if (outcome === "contended") {
      contentionObserved = true;
      const record = options.refuseOnContention === undefined ? null : peekAdvisoryLockRecord(lockPath);
      if (
        record !== null &&
        options.refuseOnContention !== undefined &&
        (yield* options.refuseOnContention(record))
      ) {
        const reprobe = yield* attempt();
        if (reprobe === "acquired") return { token };
        if (reprobe === "contended" && peekAdvisoryLockRecord(lockPath)?.token === record.token) {
          const now = yield* Clock.currentTimeMillis;
          return yield* new StateStoreError({
            reason: "lock",
            lockFailure: "refused",
            operation,
            path: lockPath,
            resource,
            ...holderDetails(record, now),
            message: `${resource} is already held by ${describeLockHolder(record, now)}.`,
            remediation: "Run the nested mutation in the parent command or retry after it finishes.",
          });
        }
      }
      yield* wait.onContention();
    }
    // Only an attempt may report a timeout: a stalled host can spend the budget with the lock free.
    const remaining = yield* wait.remaining;
    if (remaining <= 0) return yield* wait.timeout("kernel-lock");
    if (outcome === "replaced") {
      yield* Effect.tryPromise({
        try: () => mkdir(dirname(lockPath), { recursive: true, mode: 0o755 }),
        catch: (cause) => error(lockPath, cause),
      });
    }
    yield* Effect.sleep(Math.min(delay, remaining));
    delay = Math.min(maxDelay, delay * 2);
  }
});

const acquireScoped = Effect.fn("StateStore.acquireLock")(function* (
  location: LockLocation,
  operation: string,
  options: NativeLockOptions,
) {
  // Close immediately on failed acquisition, even if the caller catches it in a long-lived scope.
  // In reverse finalizer order the native handle closes before the local ticket is released.
  const scope = yield* Scope.fork(yield* Effect.scope);
  return yield* acquire(location, operation, options).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit))),
  );
});

/** The returned token is valid until the caller's scope closes. */
export const acquireAdvisoryLockAt = (sentinel: string, operation: string, options: NativeLockOptions) =>
  acquireScoped({ path: sentinel, kind: "sentinel" }, operation, options);

export const withAdvisoryLockUsing =
  (privateFileAccess: PrivateFileAccess, options: StateLockOptions = {}) =>
  <A, E, R>(
    file: string,
    operation: string,
    body: Effect.Effect<A, E, R>,
    callOptions: StateLockOptions = {},
  ) =>
    Effect.scopedWith((scope) =>
      acquireScoped({ path: file, kind: "target" }, operation, {
        ...options,
        ...callOptions,
        privateFileAccess,
      }).pipe(Effect.provideService(Scope.Scope, scope), Effect.andThen(body)),
    );
