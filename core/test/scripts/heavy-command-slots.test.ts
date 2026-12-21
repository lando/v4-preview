import { describe, expect, test } from "bun:test";
import { HEAVY_ENV } from "../../../scripts/heavy-command-plan.ts";
import {
  type BusySlot,
  type HeldSlot,
  type Holder,
  type SlotAttempt,
  waitForSlot,
  waitingLine,
} from "../../../scripts/heavy-command-slots.ts";

const holder = (pid: number, startedAt: number): Holder => ({
  pid,
  worktree: `wt-${pid}`,
  label: "typecheck",
  command: "tsc -b",
  startedAt,
});

const held = (slot: number): HeldSlot => ({ slot, fd: 40 + slot, publish: () => {}, release: () => {} });

/** Slot states per poll round; each round answers every slot once. */
const scriptedLocks = (rounds: readonly (readonly (Holder | undefined | "free")[])[]) => {
  let attempts = 0;
  return {
    tryAcquire: async (slot: number): Promise<SlotAttempt> => {
      const width = rounds[0]?.length ?? 1;
      const round = rounds[Math.min(Math.floor(attempts / width), rounds.length - 1)];
      attempts++;
      const state = round?.[slot];
      return state === "free"
        ? { kind: "acquired", held: held(slot) }
        : { kind: "busy", slot, holder: state };
    },
  };
};

const fakeClock = () => {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
};

describe("waitForSlot", () => {
  test("takes the first free slot without printing a waiting line", async () => {
    const reports: (readonly BusySlot[])[] = [];
    const slot = await waitForSlot({
      slots: 2,
      locks: scriptedLocks([[holder(1, 0), "free"]]),
      clock: fakeClock(),
      report: (busy) => reports.push(busy),
    });
    expect(slot.slot).toBe(1);
    expect(reports).toEqual([]);
  });

  const waitOn = async (rounds: readonly (readonly (Holder | undefined | "free")[])[]) => {
    const reports: { readonly at: number; readonly pids: readonly (number | undefined)[] }[] = [];
    const clock = fakeClock();
    const slot = await waitForSlot({
      slots: 1,
      locks: scriptedLocks([...rounds, ["free"]]),
      clock,
      report: (busy) => reports.push({ at: clock.now(), pids: busy.map((entry) => entry.holder?.pid) }),
    });
    return { slot: slot.slot, reports };
  };
  const repeat = (count: number, state: Holder | undefined) => Array.from({ length: count }, () => [state]);

  test("reports holders when they change and at least once a minute, then runs when a slot frees", async () => {
    expect(await waitOn([...repeat(30, holder(101, 0)), ...repeat(70, holder(202, 30_000))])).toEqual({
      slot: 0,
      reports: [
        { at: 0, pids: [101] },
        { at: 30_000, pids: [202] },
        { at: 90_000, pids: [202] },
      ],
    });
  });

  test("a holder still publishing its sidecar is named once it appears, never first as unknown", async () => {
    expect(await waitOn([[undefined], ...repeat(5, holder(101, 0))])).toEqual({
      slot: 0,
      reports: [{ at: 1_000, pids: [101] }],
    });
  });

  test("a holder that never publishes is reported as unknown once the grace runs out", async () => {
    expect((await waitOn(repeat(5, undefined))).reports).toEqual([{ at: 2_000, pids: [undefined] }]);
  });
});

test("the waiting line names the slot count and each holder's pid, worktree, command, and elapsed time", () => {
  const line = waitingLine({
    label: "gate-pr",
    slots: 1,
    busy: [{ kind: "busy", slot: 0, holder: holder(4242, 1_000) }],
    now: 186_000,
  });
  for (const part of ["gate-pr", HEAVY_ENV.slots, "4242", "wt-4242", "tsc -b", "3m05s"])
    expect(line).toContain(part);
});
