import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber } from "effect";

import { ADVISORY_LOCK_SUFFIX, acquireAdvisoryLockAt } from "../../src/lock.ts";
import type { PrivateFileAccess } from "../../src/private-file-access.ts";
import { sourceHolderCommand, spawnHolder } from "./native-lock-support.ts";

let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lando-lock-acl-wait-")));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("slow file-permission setup does not expire a concurrent waiter's short lock budget", async () => {
  const sentinel = join(dir, `fresh${ADVISORY_LOCK_SUFFIX}`);
  const setupEntered = Deferred.makeUnsafe<void>();
  let slowCalls = 0;
  const slowAccess: PrivateFileAccess = {
    enforce: async () => undefined,
    verify: async () => {
      slowCalls += 1;
      if (slowCalls === 1) {
        Deferred.doneUnsafe(setupEntered, Effect.void);
        await Bun.sleep(250);
      }
    },
  };

  await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(
        Effect.scoped(
          acquireAdvisoryLockAt(sentinel, "mutate", {
            privateFileAccess: slowAccess,
            timeoutMs: 80,
            resource: "volume-initialization",
          }),
        ),
      );
      yield* Deferred.await(setupEntered);
      // Second caller has only an 80ms budget while first is in 250ms ACL verify.
      const second = yield* Effect.forkChild(
        Effect.scoped(
          acquireAdvisoryLockAt(sentinel, "mutate", {
            privateFileAccess: slowAccess,
            timeoutMs: 80,
            resource: "volume-initialization",
          }),
        ),
      );

      const [firstLock, secondLock] = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
      expect(firstLock.token.length).toBeGreaterThan(0);
      expect(secondLock.token.length).toBeGreaterThan(0);
    }),
  );
});

test("nonblocking timeoutMs 0 still fails immediately while a holder is in permission setup", async () => {
  const sentinel = join(dir, `nonblocking${ADVISORY_LOCK_SUFFIX}`);
  const setupEntered = Deferred.makeUnsafe<void>();
  const releaseSetup = Deferred.makeUnsafe<void>();
  const blockedAccess: PrivateFileAccess = {
    enforce: async () => undefined,
    verify: async () => {
      Deferred.doneUnsafe(setupEntered, Effect.void);
      await Effect.runPromise(Deferred.await(releaseSetup));
    },
  };

  await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(
        Effect.scoped(
          acquireAdvisoryLockAt(sentinel, "mutate", {
            privateFileAccess: blockedAccess,
            timeoutMs: 2_000,
          }),
        ),
      );
      yield* Deferred.await(setupEntered);

      const started = Date.now();
      const nonblocking = yield* Effect.forkChild(
        Effect.result(
          Effect.scoped(
            acquireAdvisoryLockAt(sentinel, "probe", {
              privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
              timeoutMs: 0,
              resource: "probe-lock",
            }),
          ),
        ),
      ).pipe(Effect.flatMap(Fiber.join));

      expect(Date.now() - started).toBeLessThan(500);
      expect(nonblocking).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "StateStoreError",
          reason: "lock",
          lockFailure: "timeout",
          timeoutMs: 0,
        },
      });
      if (nonblocking._tag === "Failure") {
        expect(nonblocking.failure.message).toContain("waiting at in-process gate");
      }

      Deferred.doneUnsafe(releaseSetup, Effect.void);
      yield* Fiber.join(first);
    }),
  );
});

test("real contention after permission setup still times out and reports excluded setup time", async () => {
  const sentinel = join(dir, `contended${ADVISORY_LOCK_SUFFIX}`);
  const setupEntered = Deferred.makeUnsafe<void>();
  const holderReady = Deferred.makeUnsafe<void>();
  const releaseHolder = Deferred.makeUnsafe<void>();
  let slowOnce = true;
  const slowAccess: PrivateFileAccess = {
    enforce: async () => undefined,
    verify: async () => {
      if (slowOnce) {
        slowOnce = false;
        Deferred.doneUnsafe(setupEntered, Effect.void);
        await Bun.sleep(150);
      }
    },
  };

  await Effect.runPromise(
    Effect.gen(function* () {
      const holder = yield* Effect.forkChild(
        Effect.scoped(
          Effect.gen(function* () {
            yield* acquireAdvisoryLockAt(sentinel, "hold", {
              privateFileAccess: slowAccess,
              timeoutMs: 2_000,
              resource: "shared-state",
            });
            Deferred.doneUnsafe(holderReady, Effect.void);
            yield* Deferred.await(releaseHolder);
          }),
        ),
      );
      yield* Deferred.await(setupEntered);

      const waiter = yield* Effect.forkChild(
        Effect.result(
          Effect.scoped(
            acquireAdvisoryLockAt(sentinel, "wait", {
              privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
              timeoutMs: 60,
              resource: "shared-state",
            }),
          ),
        ),
      );

      yield* Deferred.await(holderReady);
      const outcome = yield* Fiber.join(waiter);
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "StateStoreError",
          reason: "lock",
          lockFailure: "timeout",
          timeoutMs: 60,
        },
      });
      if (outcome._tag === "Failure") {
        expect(outcome.failure.message).toContain("permission setup");
        expect(outcome.failure.message).toContain("excluded");
      }

      Deferred.doneUnsafe(releaseHolder, Effect.void);
      yield* Fiber.join(holder);
    }),
  );
});

test("contended kernel retries do not re-run verify or extend deadlines past timeoutMs", async () => {
  const sentinel = join(dir, `external-contended${ADVISORY_LOCK_SUFFIX}`);
  let verifyCalls = 0;
  const slowVerify: PrivateFileAccess = {
    enforce: async () => undefined,
    verify: async () => {
      verifyCalls += 1;
      await Bun.sleep(60);
    },
  };

  const holder = await spawnHolder(sourceHolderCommand(), sentinel, { mode: "exclusive" });
  try {
    const started = Date.now();
    const result = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          acquireAdvisoryLockAt(sentinel, "waiter", {
            privateFileAccess: slowVerify,
            timeoutMs: 120,
            resource: "external-lock",
          }),
        ),
      ),
    );
    const elapsed = Date.now() - started;
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "StateStoreError",
        reason: "lock",
        lockFailure: "timeout",
        timeoutMs: 120,
      },
    });
    // First probe verifies once (60ms excluded) then 120ms real contention timeout; must not loop verify.
    expect(verifyCalls).toBe(1);
    expect(elapsed).toBeLessThan(800);
  } finally {
    holder.release();
    await holder.exited;
  }
});
