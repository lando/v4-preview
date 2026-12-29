import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import type { StateLockOptions } from "@lando/sdk/services";
import { Clock, Effect, Exit, Option, Scope } from "effect";
import { attemptNativeLock } from "./lock-attempt.ts";
import { lockGate } from "./lock-gate.ts";
import { LockHolder } from "./lock-holder.ts";
import { type LockLocation, recreateLockParent, resolveLockPath } from "./lock-location.ts";
import { type AdvisoryLockRecord, peekAdvisoryLockRecord } from "./lock-record.ts";
import { makeLockReentryGuard } from "./lock-reentry.ts";
import { describeLockHolder, holderDetails, lockWaitBudget, makeLockWait } from "./lock-wait.ts";
import { NativeLockLoader, UnsafeSentinelError } from "./native-lock.ts";
import { ADVISORY_LOCK_SUFFIX } from "./path-resolution.ts";
import type { PrivateFileAccess } from "./private-file-access.ts";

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
  readonly retainSentinel?: boolean;
  /** Its owner may remove the parent when it releases the sentinel. */
  readonly retiringParent?: true;
}

const acquire = Effect.fnUntraced(function* (
  location: LockLocation,
  operation: string,
  options: NativeLockOptions,
) {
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
      ...(defect === undefined ? { reason: "lock", lockFailure: "invalid" } : { reason: "path" }),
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
  const retiringParent = options.retiringParent === true;
  const lockPath = yield* resolveLockPath(location, retiringParent, error);
  if (!retiringParent) yield* enter(lockPath);
  const recreateParent = Effect.tryPromise({
    try: () => recreateLockParent(lockPath, retiringParent),
    catch: (cause) => error(lockPath, cause),
  });
  const load = yield* NativeLockLoader;
  const openNative = yield* Effect.tryPromise({ try: load, catch: (cause) => error(lockPath, cause) });
  const start = yield* Clock.monotonicTimeNanos;
  const deadline = start + BigInt(timeoutMs) * 1_000_000n;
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

  const token = randomUUID();
  let contentionObserved = false;
  let initialEnforceTracked = false;
  let initialVerifyTracked = false;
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

  const owner = {
    token,
    resource,
    ...(holder.command === undefined ? {} : { command: holder.command }),
    ...(holder.app === undefined ? {} : { app: holder.app }),
  };
  const attempt = () =>
    attemptNativeLock(
      {
        path: lockPath,
        mode,
        retainSentinel: options.retainSentinel === true,
        retiringParent,
        owner,
      },
      { open: openNative, error: (cause) => error(lockPath, cause) },
      {
        enforce: () => runPermissionStep("enforce", () => options.privateFileAccess.enforce(lockPath)),
        verify: () => runPermissionStep("verify", () => options.privateFileAccess.verify(lockPath)),
        verifyContended: !contentionObserved,
      },
    );

  // Brief holds are millisecond-scale; a 250ms sleep burns 1/8 of their budget.
  // Operation holds can last minutes, so keep their lower steady-state poll rate.
  const maxDelay = options.wait === "operation" ? 250 : 20;
  let delay = 5;
  let reopenAttempts = 0;
  while (true) {
    const outcome = yield* attempt();
    if (outcome.kind === "acquired") return { token };
    if (outcome.kind === "replaced" && retiringParent) {
      // Losing the name is not contention and must not spend the one kernel
      // attempt of an exclusive caller that has not yet reached the lock.
      if (reopenAttempts++ >= 3) return yield* error(lockPath, outcome.openFailure);
      yield* recreateParent;
      yield* Effect.sleep(5);
      continue;
    }
    if (outcome.kind === "contended") {
      contentionObserved = true;
      const record = options.refuseOnContention === undefined ? null : peekAdvisoryLockRecord(lockPath);
      if (
        record !== null &&
        options.refuseOnContention !== undefined &&
        (yield* options.refuseOnContention(record))
      ) {
        const reprobe = yield* attempt();
        if (reprobe.kind === "acquired") return { token };
        if (reprobe.kind === "contended" && peekAdvisoryLockRecord(lockPath)?.token === record.token) {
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
    if (outcome.kind === "replaced") yield* recreateParent;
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
