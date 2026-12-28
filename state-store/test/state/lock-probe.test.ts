import { expect, test } from "bun:test";
import { unlinkSync, writeFileSync } from "node:fs";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Deferred, Effect, Fiber, Option } from "effect";
import { acquireAdvisoryLockAt } from "../../src/lock.ts";
import { advisoryLockContended, tryWithExistingSharedLock } from "../../src/lock-probe.ts";
import { NativeLockLoader, nativeLock } from "../../src/native-lock.ts";
import { lockTestAccess } from "./lock-test-access.ts";
import {
  acquireExclusive,
  acquireShared,
  removeDir,
  runWithScope,
  sentinelPath,
  tempLockDir,
} from "./native-lock-support.ts";

test("read-only probes distinguish shared and exclusive holders even on the holding fiber", async () => {
  const dir = await tempLockDir();
  const path = sentinelPath(dir);
  try {
    const contention = Effect.all([
      advisoryLockContended(path, "shared"),
      advisoryLockContended(path, "exclusive"),
    ]);
    expect(await runWithScope(acquireShared(path).pipe(Effect.andThen(contention)))).toEqual([false, true]);
    expect(await runWithScope(acquireExclusive(path).pipe(Effect.andThen(contention)))).toEqual([true, true]);
    await writeFile(path, "obsolete diagnostic record", { mode: 0o600 });
    const before = await stat(path);
    expect(await Effect.runPromise(contention)).toEqual([false, false]);
    expect(await readFile(path, "utf8")).toBe("obsolete diagnostic record");
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
  } finally {
    await removeDir(dir);
  }
});

test("an absent sentinel, including one released just before open, is never recreated", async () => {
  const dir = await tempLockDir();
  const path = sentinelPath(dir);
  try {
    const missing = join(dir, "missing", "file.lck");
    expect(await Effect.runPromise(advisoryLockContended(missing, "shared"))).toBe(false);
    await writeFile(path, "", { mode: 0o600 });
    const open = await nativeLock();
    const load: typeof nativeLock = async () => (name, intent) => {
      unlinkSync(name);
      return open(name, intent);
    };
    const probe = advisoryLockContended(path, "shared").pipe(Effect.provideService(NativeLockLoader, load));
    expect(await Effect.runPromise(probe)).toBe(false);
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await removeDir(dir);
  }
});

test("the shared body holds a read-only lock across suspension, without excluding other readers", async () => {
  const dir = await tempLockDir();
  const path = sentinelPath(dir);
  try {
    await writeFile(path, "diagnostic record", { mode: 0o600 });
    const before = await stat(path);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<string>();
        const reader = yield* Effect.forkChild(
          tryWithExistingSharedLock(
            path,
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          ),
        );
        yield* Deferred.await(entered);
        expect(yield* advisoryLockContended(path, "exclusive")).toBe(true);
        expect(yield* tryWithExistingSharedLock(path, Effect.succeed("second reader"))).toEqual(
          Option.some("second reader"),
        );
        yield* Deferred.succeed(finish, "first reader");
        return yield* Fiber.join(reader);
      }),
    );
    expect(result).toEqual(Option.some("first reader"));
    expect(await Effect.runPromise(advisoryLockContended(path, "exclusive"))).toBe(false);
    expect(await readFile(path, "utf8")).toBe("diagnostic record");
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
  } finally {
    await removeDir(dir);
  }
});

test("the shared body is skipped for absent or exclusively held sentinels", async () => {
  const dir = await tempLockDir();
  const path = sentinelPath(dir);
  try {
    const read = tryWithExistingSharedLock(path, Effect.die("body must be skipped"));
    expect(await Effect.runPromise(read)).toEqual(Option.none());
    expect(await readdir(dir)).toEqual([]);
    expect(await runWithScope(acquireExclusive(path).pipe(Effect.andThen(read)))).toEqual(Option.none());
  } finally {
    await removeDir(dir);
  }
});

test("the shared probe rejects an unsafe sentinel without running the body", async () => {
  const dir = await tempLockDir();
  try {
    const read = tryWithExistingSharedLock(dir, Effect.die("body must be skipped"));
    expect(await Effect.runPromise(Effect.flip(read))).toMatchObject({
      _tag: "StateStoreError",
      reason: "path",
    });
  } finally {
    await removeDir(dir);
  }
});

test("the shared probe propagates body failure and releases the lock", async () => {
  const dir = await tempLockDir();
  const path = sentinelPath(dir);
  try {
    await writeFile(path, "", { mode: 0o600 });
    const read = tryWithExistingSharedLock(path, Effect.fail("read failed"));
    expect(await Effect.runPromise(Effect.flip(read))).toBe("read failed");
    expect(await Effect.runPromise(advisoryLockContended(path, "exclusive"))).toBe(false);
  } finally {
    await removeDir(dir);
  }
});

test("a failed retained advisory lock clears its diagnostics and releases the lock", async () => {
  const dir = await tempLockDir();
  const path = sentinelPath(dir);
  try {
    const acquire = Effect.scoped(
      acquireAdvisoryLockAt(path, "withLock", {
        privateFileAccess: lockTestAccess,
        retainSentinel: true,
      }).pipe(Effect.andThen(Effect.fail("operation failed"))),
    );
    expect(await Effect.runPromise(Effect.flip(acquire))).toBe("operation failed");
    expect(await readFile(path, "utf8")).toBe("");
    expect(await Effect.runPromise(tryWithExistingSharedLock(path, Effect.succeed("idle")))).toEqual(
      Option.some("idle"),
    );
  } finally {
    await removeDir(dir);
  }
});

test("the shared probe releases the lock on interruption", async () => {
  const dir = await tempLockDir();
  const path = sentinelPath(dir);
  try {
    await writeFile(path, "", { mode: 0o600 });
    await Effect.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const reader = yield* Effect.forkChild(
          tryWithExistingSharedLock(
            path,
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        );
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(reader);
        expect(yield* advisoryLockContended(path, "exclusive")).toBe(false);
      }),
    );
  } finally {
    await removeDir(dir);
  }
});

test("an interrupted kernel probe is neither contention nor proof that the lock is free", async () => {
  const dir = await tempLockDir();
  const path = sentinelPath(dir);
  try {
    await writeFile(path, "", { mode: 0o600 });
    const open = await nativeLock();
    const load: typeof nativeLock = async () => (name, intent) => ({
      ...open(name, intent),
      tryLock: () => "interrupted",
    });
    const probe = advisoryLockContended(path, "shared").pipe(Effect.provideService(NativeLockLoader, load));
    expect(await Effect.runPromise(Effect.flip(probe))).toMatchObject({
      _tag: "StateStoreError",
      reason: "lock",
    });
  } finally {
    await removeDir(dir);
  }
});

if (process.platform !== "win32") {
  test.each([false, true])("a release after open checks the named inode (replaced: %s)", async (replaced) => {
    const dir = await tempLockDir();
    const path = sentinelPath(dir);
    try {
      await writeFile(path, "", { mode: 0o600 });
      const open = await nativeLock();
      const load: typeof nativeLock = async () => (name, intent) => {
        const handle = open(name, intent);
        unlinkSync(name);
        if (replaced) writeFileSync(name, "successor", { mode: 0o600 });
        return handle;
      };
      const probe = advisoryLockContended(path, "shared").pipe(Effect.provideService(NativeLockLoader, load));
      if (replaced) {
        expect(await Effect.runPromise(Effect.flip(probe))).toMatchObject({ _tag: "StateStoreError" });
        expect(await readFile(path, "utf8")).toBe("successor");
      } else {
        expect(await Effect.runPromise(probe)).toBe(false);
        expect(await readdir(dir)).toEqual([]);
      }
    } finally {
      await removeDir(dir);
    }
  });
}
