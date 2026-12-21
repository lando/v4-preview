import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flockPool, poolDirectory } from "../../../scripts/heavy-command-lock.ts";

describe("poolDirectory", () => {
  test.each([
    ["the user's runtime directory is theirs", "/run/user/1000/lando-heavy", 1000],
    ["the runtime directory is missing", "/tmp/lando-heavy-1000", undefined],
    ["the runtime directory belongs to someone else", "/tmp/lando-heavy-1000", 0],
  ])("when %s it is %s", (_name, expected, owner) => {
    expect(poolDirectory(1000, (path) => (path === "/run/user/1000" ? owner : undefined))).toBe(expected);
  });
});

const flock = Bun.which("flock");

describe.skipIf(flock === null)("flockPool on a temporary directory", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lando-heavy-pool-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const pool = () => flockPool({ dir, flock: flock ?? "flock" });

  test("admission rounds never overlap: a second waits until the first is done", async () => {
    const events: string[] = [];
    let finishFirst: () => void = () => {};
    const first = pool().exclusive(async () => {
      events.push("first starts");
      await new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
      events.push("first ends");
      return 1;
    });
    while (events.length === 0) await Bun.sleep(5);
    const second = pool().exclusive(async () => {
      events.push("second starts");
      return 2;
    });
    await Bun.sleep(200);
    finishFirst();
    expect([await first, await second]).toEqual([
      { kind: "held", value: 1 },
      { kind: "held", value: 2 },
    ]);
    expect(events).toEqual(["first starts", "first ends", "second starts"]);
  });

  test("a round that throws still frees the mutex", async () => {
    await expect(pool().exclusive(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await pool().exclusive(async () => "next")).toEqual({ kind: "held", value: "next" });
  });

  test("ready markers: created by the scope, forgotten by the wrapper, swept once their unit is gone", () => {
    const ready = pool().readyPath("lando-heavy-typecheck-1-a");
    expect(pool().isReady("lando-heavy-typecheck-1-a")).toBe(false);
    writeFileSync(ready, "");
    writeFileSync(pool().readyPath("lando-heavy-gate-pr-2-b"), "");
    writeFileSync(join(dir, "pool.lock"), "");
    expect(pool().isReady("lando-heavy-typecheck-1-a")).toBe(true);

    pool().sweep(new Set(["lando-heavy-typecheck-1-a"]));
    expect(readdirSync(dir).sort()).toEqual(["lando-heavy-typecheck-1-a.ready", "pool.lock"]);
    pool().forget("lando-heavy-typecheck-1-a");
    expect(existsSync(ready)).toBe(false);
  });
});
