import { describe, expect, test } from "bun:test";
import type { Budget } from "../../../scripts/heavy-command-plan.ts";
import {
  type HeldSlot,
  type Holder,
  type Pool,
  type SlotAttempt,
  admit,
  waitingLine,
} from "../../../scripts/heavy-command-slots.ts";

const GIB = 1024 ** 3;
const oneSlot: Budget = { slots: 1, memoryMax: 24 * GIB, swapMax: GIB };

const holder = (pid: number, startedAt: number): Holder => ({
  pid,
  unit: `lando-heavy-typecheck-${pid}-abc`,
  workloadPid: pid + 1,
  worktree: `wt-${pid}`,
  label: "typecheck",
  command: "tsc -b",
  startedAt,
});

const held = (slot: number): HeldSlot => ({
  slot,
  previous: undefined,
  publish: () => {},
  release: () => {},
});

type SlotState = Holder | undefined | "free";

/** A pool whose slots answer per poll round; each round asks every slot of the budget once. */
const scriptedPool = (input: {
  readonly rounds: readonly (readonly SlotState[])[];
  readonly recorded?: Budget;
  readonly active?: boolean;
}) => {
  const records: Budget[] = [];
  let recorded = input.recorded;
  let attempts = 0;
  const width = input.rounds[0]?.length ?? 1;
  const pool: Pool = {
    exclusive: (round) => round(),
    recorded: () => recorded,
    record: (budget) => {
      records.push(budget);
      recorded = budget;
    },
    active: async () => input.active ?? false,
    tryAcquire: async (slot): Promise<SlotAttempt> => {
      const round = input.rounds[Math.min(Math.floor(attempts / width), input.rounds.length - 1)];
      attempts++;
      const state = round?.[slot];
      return state === "free"
        ? { kind: "acquired", held: held(slot) }
        : { kind: "busy", slot, holder: state };
    },
  };
  return { pool, records };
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

const waitOn = async (rounds: readonly (readonly SlotState[])[]) => {
  const reports: { readonly at: number; readonly pids: readonly (number | undefined)[] }[] = [];
  const clock = fakeClock();
  const admitted = await admit({
    pool: scriptedPool({ rounds: [...rounds, ["free"]] }).pool,
    fresh: oneSlot,
    clock,
    report: (busy) => reports.push({ at: clock.now(), pids: busy.map((entry) => entry.holder?.pid) }),
    joined: () => {},
  });
  return { slot: admitted.held.slot, reports };
};
const repeat = (count: number, state: Holder | undefined) => Array.from({ length: count }, () => [state]);

describe("admission to the pool", () => {
  test("the first holder of an idle pool records its own budget and runs under it", async () => {
    const fresh: Budget = { slots: 2, memoryMax: 12 * GIB, swapMax: GIB };
    const { pool, records } = scriptedPool({ rounds: [[holder(1, 0), "free"]], recorded: oneSlot });
    const admitted = await admit({ pool, fresh, clock: fakeClock(), report: () => {}, joined: () => {} });
    expect(records).toEqual([fresh]);
    expect({ slot: admitted.held.slot, budget: admitted.budget }).toEqual({ slot: 1, budget: fresh });
  });

  test.each([
    [
      "after waiting",
      [
        [holder(1, 0), holder(2, 0)],
        [holder(1, 0), "free"],
      ],
    ],
    ["with a slot free at once", [[holder(1, 0), "free"]]],
  ] as const)(
    "a caller joining a running pool %s uses its recorded budget, whatever it asked for",
    async (_name, rounds) => {
      const running: Budget = { slots: 2, memoryMax: 12 * GIB, swapMax: GIB };
      const joined: Budget[] = [];
      const { pool, records } = scriptedPool({ rounds, recorded: running, active: true });
      const admitted = await admit({
        pool,
        fresh: oneSlot,
        clock: fakeClock(),
        report: () => {},
        joined: (budget) => joined.push(budget),
      });
      expect(records).toEqual([]);
      expect(joined).toEqual([running]);
      expect({ slot: admitted.held.slot, budget: admitted.budget }).toEqual({ slot: 1, budget: running });
    },
  );

  test("takes a free slot without printing a waiting line", async () => {
    expect(await waitOn([])).toEqual({ slot: 0, reports: [] });
  });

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

  test("a holder still publishing its record is named once it appears, never first as unknown", async () => {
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
  for (const part of ["gate-pr", "1 heavy-command slot", "4242", "wt-4242", "tsc -b", "3m05s"])
    expect(line).toContain(part);
  expect(line).not.toContain("LANDO_HEAVY");
});
