import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flockPool, poolDirectory } from "../../../scripts/heavy-command-pool.ts";
import type { HeldSlot, Holder, Pool, SlotAttempt } from "../../../scripts/heavy-command-slots.ts";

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

  const record: Holder = {
    pid: 4242,
    unit: "lando-heavy-typecheck-4242-abc",
    workloadPid: 4243,
    worktree: "wt",
    label: "typecheck",
    command: "tsc -b",
    startedAt: 1,
  };
  const pool = (checks: { alive?: boolean; inScope?: boolean } = {}): Pool =>
    flockPool({
      dir,
      flock: flock ?? "flock",
      isAlive: () => checks.alive ?? true,
      inScope: () => checks.inScope ?? true,
    });
  const take = async (from: Pool, slot = 0): Promise<HeldSlot> => {
    const attempt = await from.tryAcquire(slot);
    if (attempt.kind !== "acquired") throw new Error(`slot ${slot} was busy`);
    return attempt.held;
  };
  const busyHolder = (attempt: SlotAttempt) => (attempt.kind === "busy" ? attempt.holder : "acquired");

  test("a held slot is busy for everyone else and named by its published record", async () => {
    const held = await take(pool());
    held.publish(record);
    expect(busyHolder(await pool().tryAcquire(0))).toEqual(record);
    expect(await pool().active()).toBe(true);
    held.release();
    expect(await pool().active()).toBe(false);
  });

  test.each([
    ["malformed JSON", "{not json", {}],
    ["a record whose wrapper is gone", JSON.stringify(record), { alive: false }],
    ["a record whose workload left its scope (pid reuse)", JSON.stringify(record), { inScope: false }],
  ])("%s reads as an unknown holder instead of aborting the waiter", async (_name, sidecar, checks) => {
    const held = await take(pool());
    writeFileSync(join(dir, "slot-0.json"), sidecar);
    expect(busyHolder(await pool(checks).tryAcquire(0))).toBeUndefined();
    held.release();
  });

  test("taking a slot hands over the record its previous holder left behind", async () => {
    writeFileSync(join(dir, "slot-0.json"), JSON.stringify(record));
    expect((await take(pool())).previous).toEqual(record);
  });

  test("releasing frees the slot even when its record cannot be removed", async () => {
    const held = await take(pool());
    mkdirSync(join(dir, "slot-0.json", "pinned"), { recursive: true });
    expect(() => held.release()).toThrow();
    expect((await pool().tryAcquire(0)).kind).toBe("acquired");
  });

  test("the pool budget survives a round-trip and a malformed record reads as none", () => {
    const budget = { slots: 2, memoryMax: 1024 ** 3, swapMax: 0 };
    pool().record(budget);
    expect(pool().recorded()).toEqual(budget);
    writeFileSync(join(dir, "pool.json"), "{");
    expect(pool().recorded()).toBeUndefined();
  });
});
