import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, chown, mkdir, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Clock, Effect } from "effect";
import { holdExclusiveLandoUse, withLandoInUse } from "../../src/in-use-lock";
import {
  removeDir,
  runWithScope,
  sourceHolderCommand,
  spawnHolder,
  tempLockDir,
} from "./native-lock-support";

test("multiple commands can hold a data root, but uninstall cannot enter", async () => {
  const root = await tempLockDir();
  try {
    const child = await spawnHolder(sourceHolderCommand(), join(root, "in-use.lck"), { mode: "shared" });
    try {
      expect(await Effect.runPromise(withLandoInUse(root, Effect.succeed("ran")))).toBe("ran");
      await expect(runWithScope(holdExclusiveLandoUse(root))).rejects.toMatchObject({
        _tag: "LandoInUseError",
        reason: "command-running",
      });
    } finally {
      child.release();
      expect(await child.exited).toBe(0);
    }
  } finally {
    await removeDir(root);
  }
});

test("exclusive use refuses a command and a second uninstall", async () => {
  const root = await tempLockDir();
  try {
    const child = await spawnHolder(sourceHolderCommand(), join(root, "in-use.lck"));
    try {
      await expect(Effect.runPromise(withLandoInUse(root, Effect.succeed("ran")))).rejects.toMatchObject({
        _tag: "LandoInUseError",
        reason: "uninstall-running",
      });
      await expect(runWithScope(holdExclusiveLandoUse(root))).rejects.toMatchObject({
        _tag: "LandoInUseError",
        reason: "command-running",
        remediation: expect.stringMatching(/\buninstall\b.*\bMCP tool calls?\b/u),
      });
    } finally {
      child.release();
      expect(await child.exited).toBe(0);
    }
  } finally {
    await removeDir(root);
  }
});

test("a command on a stalled host runs instead of reporting an uninstall that never started", async () => {
  const root = await tempLockDir();
  try {
    let now = 0n;
    // Every look at the clock finds the lock's whole time budget already spent.
    const monotonicTimeNanosUnsafe = () => (now += 1_000_000_000n);
    const ran = Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      return yield* withLandoInUse(root, Effect.succeed("ran")).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          sleep: (duration) => clock.sleep(duration),
          monotonicTimeNanosUnsafe,
          monotonicTimeNanos: Effect.sync(monotonicTimeNanosUnsafe),
        }),
      );
    });
    expect(await Effect.runPromise(ran)).toBe("ran");
  } finally {
    await removeDir(root);
  }
});

test("root retirement does not race an opener on the retiring sentinel", async () => {
  const root = await tempLockDir();
  const sentinel = join(root, "in-use.lck");
  const child = await spawnHolder(sourceHolderCommand(), sentinel, { mode: "shared", pauseAt: "opened" });
  const retire = runWithScope(Effect.map(holdExclusiveLandoUse(root), (lock) => lock.retireDataRoot()));
  try {
    await retire;
    expect(existsSync(sentinel)).toBe(process.platform === "win32");
  } finally {
    child.release();
    expect(await child.exited).toBe(0);
  }
  try {
    await runWithScope(Effect.map(holdExclusiveLandoUse(root), (lock) => lock.retireDataRoot()));
    expect(existsSync(root)).toBe(false);
  } finally {
    await removeDir(root);
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "root retirement preserves the finished result when the parent denies removal",
  async () => {
    const parent = await tempLockDir();
    try {
      const root = join(parent, "data");
      const { mode } = await stat(parent);
      try {
        const result = await runWithScope(
          Effect.gen(function* () {
            const lock = yield* holdExclusiveLandoUse(root);
            yield* Effect.promise(() => chmod(parent, 0o500));
            lock.retireDataRoot();
            return "finished";
          }),
        );
        expect(result).toBe("finished");
        expect(existsSync(root)).toBe(true);
      } finally {
        await chmod(parent, mode & 0o777);
      }
    } finally {
      await removeDir(parent);
    }
  },
);

test("uninstall does not follow a data root that is a directory link", async () => {
  const fixture = await tempLockDir();
  try {
    const actual = join(fixture, "actual");
    const linked = join(fixture, "linked");
    await mkdir(actual);
    await symlink(actual, linked, process.platform === "win32" ? "junction" : "dir");
    await expect(runWithScope(holdExclusiveLandoUse(linked))).rejects.toMatchObject({
      _tag: "LandoInUseError",
      reason: "unavailable",
    });
    expect(existsSync(join(actual, "in-use.lck"))).toBe(false);
    expect(existsSync(linked)).toBe(true);
  } finally {
    await removeDir(fixture);
  }
});

for (const [obstruction, cause] of [
  ["is a directory", "not a regular file"],
  ["has a foreign owner", "owned by another user"],
] as const) {
  test.skipIf(obstruction === "has a foreign owner" && process.getuid?.() !== 0)(
    `uninstall reports the blocked lock path and cause when the sentinel ${obstruction}`,
    async () => {
      const fixture = await tempLockDir();
      try {
        const root = await realpath(fixture);
        const sentinel = join(root, "in-use.lck");
        if (obstruction === "is a directory") {
          await mkdir(sentinel);
        } else {
          await writeFile(sentinel, "", { mode: 0o600 });
          await chown(sentinel, 65_534, 65_534);
        }

        const result = await Effect.runPromise(Effect.result(Effect.scoped(holdExclusiveLandoUse(root))));

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "LandoInUseError",
            reason: "unavailable",
            message: expect.stringContaining(sentinel),
          },
        });
        expect(result).toMatchObject({ failure: { message: expect.stringContaining(cause) } });
      } finally {
        await removeDir(fixture);
      }
    },
  );
}
