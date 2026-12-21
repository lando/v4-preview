import { describe, expect, test } from "bun:test";
import {
  type Holder,
  type LedgerUnit,
  holderDescription,
  parseUnits,
  scopeUnit,
  unitReservation,
  waitingLine,
} from "../../../scripts/heavy-command-ledger.ts";
import { parseCgroupEvents } from "../../../scripts/heavy-command-scope.ts";

const GIB = 1024 ** 3;

const holder: Holder = {
  reserve: 15 * GIB,
  worktree: "core4 feature",
  label: "typecheck",
  command: 'tsc -b --x="a b" $HOME %n',
  startedAt: 1_000,
};

/** The shape `systemctl --user show <pattern> --property=...` prints: properties in any order, blank-line separated. */
const show = (blocks: readonly (readonly string[])[]) =>
  blocks.map((lines) => `${lines.join("\n")}\n`).join("\n");

const owned = `${scopeUnit("typecheck", { pid: 4242, start: "34884906" }, "a1b2")}.scope`;
const CGROUP = "/user.slice/user-1000.slice/user@1000.service/lando.slice/lando-heavy.slice";

describe("parseUnits", () => {
  test("reads each unit's owner, state, holder, caps, and cgroup", () => {
    const stdout = show([
      [
        "Result=success",
        "Slice=lando-heavy.slice",
        `ControlGroup=${CGROUP}/${owned}`,
        "MemoryMax=22548578304",
        "MemorySwapMax=0",
        `Id=${owned}`,
        `Description=${holderDescription(holder)}`,
        "LoadState=loaded",
        "ActiveState=active",
      ],
      [
        "Id=lando-heavy-gate-pr-7-b.scope",
        "LoadState=loaded",
        "ActiveState=failed",
        "Result=oom-kill",
        "Description=written by something else",
        "MemoryMax=infinity",
        "MemorySwapMax=infinity",
        "ControlGroup=",
        "Slice=lando-heavy.slice",
      ],
    ]);
    expect(parseUnits(stdout)).toEqual([
      {
        id: owned,
        loaded: true,
        active: "active",
        result: "success",
        owner: { pid: 4242, start: "34884906" },
        holder,
        memoryMax: 22548578304,
        swapMax: 0,
        controlGroup: `${CGROUP}/${owned}`,
        slice: "lando-heavy.slice",
      },
      {
        id: "lando-heavy-gate-pr-7-b.scope",
        loaded: true,
        active: "failed",
        result: "oom-kill",
        owner: undefined,
        holder: undefined,
        memoryMax: undefined,
        swapMax: undefined,
        controlGroup: "",
        slice: "lando-heavy.slice",
      },
    ]);
  });

  test.each([
    ["a label with digits and dashes", "test-1-2", { pid: 77, start: "123" }],
    ["a label of odd characters", "a b/c", { pid: 9, start: "45" }],
  ])("the owner is read back from the unit name for %s", (_name, label, owner) => {
    const [unit] = parseUnits(show([[`Id=${scopeUnit(label, owner, "f00d")}.scope`, "LoadState=loaded"]]));
    expect(unit?.owner).toEqual(owner);
  });

  test("no units is an empty ledger", () => {
    expect(parseUnits("")).toEqual([]);
  });

  test.each([
    ["not JSON", "lando-heavy {"],
    ["a missing field", `lando-heavy ${JSON.stringify({ ...holder, worktree: undefined })}`],
    ["a zero reservation", `lando-heavy ${JSON.stringify({ ...holder, reserve: 0 })}`],
  ])("a Description with %s names no holder", (_name, description) => {
    const [unit] = parseUnits(
      show([["Id=lando-heavy-x-1-a.scope", "LoadState=loaded", `Description=${description}`]]),
    );
    expect(unit?.holder).toBeUndefined();
  });

  test("a long command is shortened in the Description, which still parses", () => {
    const long = { ...holder, command: "x".repeat(500) };
    const [unit] = parseUnits(
      show([["Id=lando-heavy-x-1-a.scope", `Description=${holderDescription(long)}`]]),
    );
    expect(unit?.holder?.command.length).toBe(200);
  });
});

describe("unitReservation fails closed", () => {
  const unit = (overrides: Partial<LedgerUnit>): LedgerUnit => ({
    id: "lando-heavy-x-1-a.scope",
    loaded: true,
    active: "active",
    result: "success",
    owner: undefined,
    holder: undefined,
    memoryMax: undefined,
    swapMax: undefined,
    controlGroup: "",
    slice: "lando-heavy.slice",
    ...overrides,
  });

  test.each([
    ["its holder's reservation", unit({ holder, memoryMax: 2 * GIB }), 15 * GIB],
    ["its MemoryMax when no holder is readable", unit({ memoryMax: 2 * GIB }), 2 * GIB],
    ["the whole budget when neither is", unit({}), 24 * GIB],
  ])("a unit reserves %s", (_name, entry, expected) => {
    expect(unitReservation(entry, 24 * GIB)).toBe(expected);
  });
});

test("the waiting line names what is wanted, the budget, and each holder with its reservation", () => {
  const [held, unknown] = parseUnits(
    show([
      [`Id=${owned}`, "LoadState=loaded", "ActiveState=active", `Description=${holderDescription(holder)}`],
      ["Id=lando-heavy-odd-1-b.scope", "LoadState=loaded", "ActiveState=deactivating", "Description=odd"],
    ]),
  );
  if (held === undefined || unknown === undefined) throw new Error("expected two units");
  expect(
    waitingLine({
      label: "gate-pr",
      wanted: 15 * GIB,
      shared: 23.5 * GIB,
      reserved: [
        { unit: held, reserve: 15 * GIB },
        { unit: unknown, reserve: 23.5 * GIB },
      ],
      now: 191_000,
    }),
  ).toBe(
    "[heavy] gate-pr is waiting for 15.0G of 23.5G: 15.0G reserved by typecheck " +
      '(pid 4242 in core4 feature: tsc -b --x="a b" $HOME %n, 3m10s); ' +
      "23.5G reserved by lando-heavy-odd-1-b.scope (holder unknown, deactivating)",
  );
});

test.each([
  ["populated 0\nfrozen 0\n", "empty"],
  ["populated 1\nfrozen 0\n", "populated"],
  ["", "unknown"],
] as const)("cgroup.events %p reads as %s", (text, expected) => {
  expect(parseCgroupEvents(text)).toBe(expected);
});
