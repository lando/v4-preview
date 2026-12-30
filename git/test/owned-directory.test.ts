import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { openOwnedDirectory } from "../src/owned-directory.ts";
import { retryHeldOpen } from "../src/placement.ts";
import { worktreeFixture as fixture } from "./worktree-fixture.ts";

fixture("creates a folder only once and opens the existing folder again", async ({ parent }) => {
  const base = join(parent, "owned");
  await fs.mkdir(base);
  const directory = await Effect.runPromise(openOwnedDirectory(base));
  try {
    const created = await Effect.runPromise(directory.createDirectory("child", 0o755));
    expect(created).toBeDefined();
    await Effect.runPromise(created?.close ?? Effect.void);
    expect(await Effect.runPromise(directory.createDirectory("child", 0o755))).toBeUndefined();
    const exit = await Effect.runPromise(Effect.exit(directory.makeDirectory("child", 0o755)));
    expect(exit._tag).toBe("Failure");
    const child = await Effect.runPromise(directory.openDirectory("child"));
    expect(child.path).toBe(join(base, "child"));
    await Effect.runPromise(child.close);
  } finally {
    await Effect.runPromise(directory.close);
  }
});

fixture(
  "refuses a handle opened outside when the folder above changes during the open",
  async ({ parent }) => {
    const base = join(parent, "base");
    const outside = join(parent, "outside");
    const inner = join(base, "team");
    await fs.mkdir(inner, { recursive: true });
    await fs.mkdir(join(outside, "team"), { recursive: true });
    const firstBackup = join(parent, "base-old");
    const secondBackup = join(parent, "base-old-2");
    let opened = false;
    let swappedBack = false;
    const originalOpen = fs.open;
    const originalRealpath = fs.realpath;
    const openSpy = spyOn(fs, "open").mockImplementation(((...args: Parameters<typeof fs.open>) => {
      if (!opened && String(args[0]) === inner) {
        opened = true;
        return (async () => {
          await fs.rename(base, firstBackup);
          await fs.symlink(outside, base, "dir");
          const handle = await originalOpen(...args);
          await fs.unlink(base);
          await fs.rename(firstBackup, base);
          return handle;
        })();
      }
      return originalOpen(...args);
    }) as typeof fs.open);
    const realpathSpy = spyOn(fs, "realpath").mockImplementation(((
      ...args: Parameters<typeof fs.realpath>
    ) => {
      return (async () => {
        const physical = await originalRealpath(...args);
        if (opened && !swappedBack && String(args[0]) === inner) {
          swappedBack = true;
          await fs.rename(base, secondBackup);
          await fs.symlink(outside, base, "dir");
        }
        return physical;
      })();
    }) as typeof fs.realpath);
    try {
      const exit = await Effect.runPromise(Effect.exit(openOwnedDirectory(inner)));
      expect(opened).toBe(true);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
          reason: "git-redirected",
          message: expect.stringContaining(JSON.stringify(inner)),
        });
    } finally {
      openSpy.mockRestore();
      realpathSpy.mockRestore();
      try {
        if ((await fs.lstat(base)).isSymbolicLink()) await fs.unlink(base);
      } catch {}
      for (const backup of [secondBackup, firstBackup]) {
        try {
          await fs.lstat(backup);
          await fs.rename(backup, base);
          break;
        } catch {}
      }
    }
  },
  ["linux"],
);

test("returns the last attempt's own result after retrying held moves", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let calls = 0;
      const attempt = Effect.suspend(() => {
        calls += 1;
        return Effect.succeed(calls <= 7 ? ("held" as const) : ("cross-device" as const));
      });
      const fiber = yield* Effect.forkChild(retryHeldOpen(attempt));
      for (const delay of [50, 100, 200, 400, 800, 1600, 3200]) {
        yield* Effect.yieldNow;
        yield* TestClock.adjust(`${delay} millis`);
      }
      expect(yield* Fiber.join(fiber)).toBe("cross-device");
      expect(calls).toBe(8);
    }).pipe(Effect.provide(TestClock.layer())),
  ));
