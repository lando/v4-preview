import { expect, test } from "bun:test";
import { unlinkSync, writeFileSync } from "node:fs";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { advisoryLockContended } from "../../src/lock-probe.ts";
import { NativeLockLoader, nativeLock } from "../../src/native-lock.ts";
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

test("a probe refuses an unsafe sentinel", async () => {
  const dir = await tempLockDir();
  try {
    expect(await Effect.runPromise(Effect.flip(advisoryLockContended(dir, "shared")))).toMatchObject({
      _tag: "StateStoreError",
      reason: "path",
    });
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
      lockFailure: "refused",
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
        expect(await Effect.runPromise(Effect.flip(probe))).toMatchObject({
          _tag: "StateStoreError",
          reason: "lock",
          lockFailure: "refused",
        });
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
