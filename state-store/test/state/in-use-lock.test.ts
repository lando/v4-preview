import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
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
      });
    } finally {
      child.release();
      expect(await child.exited).toBe(0);
    }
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
