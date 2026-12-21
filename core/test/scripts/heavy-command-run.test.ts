import { describe, expect, test } from "bun:test";
import { type Budget, HEAVY_ENV } from "../../../scripts/heavy-command-plan.ts";
import { type Exit, type HeavyHost, rerunSelf, runHeavyCommand } from "../../../scripts/heavy-command-run.ts";
import type { Holder, Pool } from "../../../scripts/heavy-command-slots.ts";

const GIB = 1024 ** 3;
/** The fresh budget a 32 GiB host derives: one slot, 24 GiB, 1 GiB swap. */
const DERIVED_MEMORY_MAX = `MemoryMax=${24 * GIB}`;

interface UnitState {
  readonly active: string;
  readonly result: string;
}
const ACTIVE: UnitState = { active: "active", result: "success" };
const INACTIVE: UnitState = { active: "inactive", result: "success" };

interface Scenario {
  readonly env?: HeavyHost["env"];
  /** Which systemd-run flags the user manager accepts. */
  readonly scopes?: "literal" | "legacy" | "none";
  readonly missing?: readonly string[];
  /** The workload's scope once the workload's main process has exited. */
  readonly afterExit?: UnitState;
  /** The scope once `systemctl stop` returns. */
  readonly afterStop?: UnitState;
  readonly exit?: Exit;
  /** Holds the workload's exit until the test resolves it. */
  readonly manualExit?: boolean;
  readonly showFails?: boolean;
  readonly resetFails?: boolean;
  readonly throwOnShow?: boolean;
  readonly previous?: Holder;
  readonly units?: Readonly<Record<string, UnitState>>;
  readonly recorded?: Budget;
  readonly active?: boolean;
  readonly self?: HeavyHost["self"];
}

/**
 * A host whose systemd and pool are small state machines. `events` is the order of everything
 * observable: spawns, systemctl actions, slot publication and release, forwarded signals.
 */
const fakeHost = (scenario: Scenario = {}) => {
  const events: string[] = [];
  const stderr: string[] = [];
  const spawned: { readonly command: readonly string[]; readonly env: HeavyHost["env"] }[] = [];
  const published: Holder[] = [];
  const units = new Map<string, UnitState>(Object.entries(scenario.units ?? {}));
  const listeners: ((signal: NodeJS.Signals) => void)[] = [];
  const graceTimers: (() => void)[] = [];
  let finish: (exit: Exit) => void = () => {};
  let now = 0;
  let poolRequested = false;

  const pool: Pool = {
    exclusive: (round) => round(),
    recorded: () => scenario.recorded,
    record: () => {},
    active: async () => scenario.active ?? false,
    tryAcquire: async (slot) => {
      events.push(`acquire ${slot}`);
      return {
        kind: "acquired",
        held: {
          slot,
          previous: scenario.previous,
          publish: (holder) => {
            events.push("publish");
            published.push(holder);
          },
          release: () => void events.push("release"),
        },
      };
    },
  };

  const host: HeavyHost = {
    platform: "linux",
    env: scenario.env ?? { PATH: "/usr/bin" },
    cwd: "/work/core4-feature",
    pid: 77,
    self: scenario.self ?? { execPath: "/usr/bin/bun", execArgv: [], argv: ["/usr/bin/bun", "script.ts"] },
    which: (name) => (scenario.missing?.includes(name) ? null : `/usr/bin/${name}`),
    memTotal: () => 32 * GIB,
    pool: () => {
      poolRequested = true;
      return pool;
    },
    run: async (command) => {
      const [, , verb, name = ""] = command;
      if (command.includes("--collect")) {
        const literal = command.includes("--expand-environment=no");
        const accepted =
          scenario.scopes === "legacy" ? !literal : (scenario.scopes ?? "literal") === "literal";
        return { code: accepted ? 0 : 1, stdout: "" };
      }
      const unit = units.get(name) ?? INACTIVE;
      switch (verb) {
        case "show":
          if (scenario.throwOnShow) throw new Error("spawn EACCES");
          return scenario.showFails
            ? { code: 1, stdout: "" }
            : { code: 0, stdout: `ActiveState=${unit.active}\nResult=${unit.result}\n` };
        case "stop":
          events.push(`stop ${name}`);
          units.set(name, scenario.afterStop ?? INACTIVE);
          return { code: 0, stdout: "" };
        case "reset-failed":
          events.push(`reset-failed ${name}`);
          if (scenario.resetFails) return { code: 1, stdout: "" };
          units.set(name, INACTIVE);
          return { code: 0, stdout: "" };
        default:
          throw new Error(`unexpected command ${command.join(" ")}`);
      }
    },
    spawn: (command, env) => {
      events.push("spawn");
      spawned.push({ command, env });
      const unit = command.find((arg) => arg.startsWith("--unit="))?.slice("--unit=".length);
      if (unit !== undefined) units.set(`${unit}.scope`, ACTIVE);
      const exited = new Promise<Exit>((resolve) => {
        finish = (exit) => {
          events.push("exit");
          // A scope already stopped stays as the stop left it.
          if (unit !== undefined && units.get(`${unit}.scope`) === ACTIVE)
            units.set(`${unit}.scope`, scenario.afterExit ?? INACTIVE);
          resolve(exit);
        };
      });
      if (scenario.manualExit !== true)
        queueMicrotask(() => finish(scenario.exit ?? { kind: "code", code: 0 }));
      return { pid: 5150, kill: (signal) => void events.push(`kill ${signal}`), exited };
    },
    onSignal: (listener) => {
      listeners.push(listener);
      return () => void listeners.splice(listeners.indexOf(listener), 1);
    },
    clock: {
      now: () => now,
      // The signal grace waits for the test; every shorter sleep passes at once.
      sleep: (ms) => {
        if (ms < 5_000) {
          now += ms;
          return Promise.resolve();
        }
        return new Promise((resolve) => graceTimers.push(() => resolve()));
      },
    },
    stderr: (line) => void stderr.push(line),
  };
  const unitOf = () => spawned[0]?.command.find((arg) => arg.startsWith("--unit="))?.slice("--unit=".length);
  return {
    host,
    events,
    stderr,
    spawned,
    published,
    unitOf,
    poolRequested: () => poolRequested,
    signal: (signal: NodeJS.Signals) => {
      for (const listener of [...listeners]) listener(signal);
    },
    exit: (exit: Exit) => finish(exit),
    elapseGrace: () => {
      for (const timer of graceTimers.splice(0)) timer();
    },
  };
};

const typecheck = { label: "typecheck", command: ["tsc", "-b"] } as const;

const settle = async (until: () => boolean): Promise<void> => {
  for (let turn = 0; turn < 100 && !until(); turn++) await Bun.sleep(0);
  expect(until()).toBe(true);
};

describe("passing through", () => {
  test.each([
    ["CI", { CI: "1" }],
    ["a nested heavy command", { [HEAVY_ENV.held]: "0" }],
  ])(
    "under %s runs the bare command with its environment untouched and takes no slot",
    async (_name, env) => {
      const fake = fakeHost({ env, exit: { kind: "code", code: 3 } });
      expect(await runHeavyCommand(typecheck, fake.host)).toEqual({ kind: "code", code: 3 });
      expect(fake.spawned).toEqual([{ command: ["tsc", "-b"], env }]);
      expect({ pool: fake.poolRequested(), stderr: fake.stderr }).toEqual({ pool: false, stderr: [] });
    },
  );

  test("forwards a signal to the bare command", async () => {
    const fake = fakeHost({ env: { CI: "1" }, manualExit: true });
    const result = runHeavyCommand(typecheck, fake.host);
    await settle(() => fake.events.includes("spawn"));
    fake.signal("SIGINT");
    fake.exit({ kind: "signal", signal: "SIGINT" });
    expect(await result).toEqual({ kind: "signal", signal: "SIGINT" });
    expect(fake.events).toEqual(["spawn", "kill SIGINT", "exit"]);
  });
});

describe("a missing command", () => {
  test.each([
    ["passing through", { CI: "1" }],
    ["limited", { PATH: "/usr/bin" }],
  ])("prints a shell-style line and exits 127 when %s, before taking a slot", async (_name, env) => {
    const fake = fakeHost({ env, missing: ["tsc"] });
    expect(await runHeavyCommand(typecheck, fake.host)).toEqual({ kind: "code", code: 127 });
    expect(fake.stderr).toEqual(["heavy-command: tsc: command not found"]);
    expect({ spawned: fake.spawned, pool: fake.poolRequested() }).toEqual({ spawned: [], pool: false });
  });
});

describe("a capped run", () => {
  test("runs in a literal, capped scope with the nested marker and records the wrapper as holder", async () => {
    const fake = fakeHost();
    expect(await runHeavyCommand(typecheck, fake.host)).toEqual({ kind: "code", code: 0 });
    const [workload] = fake.spawned;
    const unit = fake.unitOf();
    expect(unit).toMatch(/^lando-heavy-typecheck-77-[a-z0-9]+$/);
    expect(workload?.command.slice(0, 5)).toEqual([
      "/usr/bin/systemd-run",
      "--user",
      "--scope",
      "--quiet",
      "--expand-environment=no",
    ]);
    for (const property of [DERIVED_MEMORY_MAX, `MemorySwapMax=${GIB}`, "OOMPolicy=kill"])
      expect(workload?.command).toContain(property);
    expect(workload?.command.slice(-3)).toEqual(["--", "tsc", "-b"]);
    expect(workload?.env[HEAVY_ENV.held]).toBe("0");
    expect(fake.published).toEqual([
      {
        pid: 77,
        unit: unit ?? "",
        workloadPid: 5150,
        worktree: "core4-feature",
        label: "typecheck",
        command: "tsc -b",
        startedAt: 0,
      },
    ]);
    expect(fake.stderr).toEqual([]);
  });

  test("on systemd without --expand-environment it probes and runs without the flag", async () => {
    const fake = fakeHost({ scopes: "legacy" });
    await runHeavyCommand(typecheck, fake.host);
    expect(fake.spawned[0]?.command).not.toContain("--expand-environment=no");
    expect(fake.spawned[0]?.command.slice(0, 3)).toEqual(["/usr/bin/systemd-run", "--user", "--scope"]);
  });

  test("a daemon the command left in its scope is stopped before the slot is released", async () => {
    const fake = fakeHost({ afterExit: ACTIVE, exit: { kind: "code", code: 4 } });
    expect(await runHeavyCommand(typecheck, fake.host)).toEqual({ kind: "code", code: 4 });
    expect(fake.events).toEqual([
      "acquire 0",
      "spawn",
      "publish",
      "exit",
      `stop ${fake.unitOf()}.scope`,
      "release",
    ]);
    expect(fake.stderr).toEqual([]);
  });

  test("without systemd user scopes it notes the missing cap once and still runs holding a slot", async () => {
    const fake = fakeHost({ scopes: "none" });
    await runHeavyCommand(typecheck, fake.host);
    expect(fake.stderr).toEqual([
      "[heavy] typecheck: systemd user scopes are unavailable, so it runs without a memory cap",
    ]);
    expect(fake.spawned.map(({ command, env }) => ({ command, held: env[HEAVY_ENV.held] }))).toEqual([
      { command: ["tsc", "-b"], held: "0" },
    ]);
    expect(fake.events).toEqual(["acquire 0", "spawn", "publish", "exit", "release"]);
  });
});

describe("how a scope ended", () => {
  test("an OOM kill is reported neutrally and its failed unit is reset", async () => {
    const fake = fakeHost({
      exit: { kind: "signal", signal: "SIGKILL" },
      afterExit: { active: "failed", result: "oom-kill" },
    });
    expect(await runHeavyCommand(typecheck, fake.host)).toEqual({ kind: "signal", signal: "SIGKILL" });
    const unit = fake.unitOf();
    expect(fake.events).toEqual([
      "acquire 0",
      "spawn",
      "publish",
      "exit",
      `reset-failed ${unit}.scope`,
      "release",
    ]);
    expect(fake.stderr).toHaveLength(1);
    for (const part of [
      "MemoryMax=24.0G",
      "systemd-oomd",
      `journalctl --user -u ${unit}.scope`,
      "journalctl -u systemd-oomd",
    ])
      expect(fake.stderr[0]).toContain(part);
  });

  test("a failed unit that cannot be reset says how to clear it", async () => {
    const fake = fakeHost({ afterExit: { active: "failed", result: "exit-code" }, resetFails: true });
    await runHeavyCommand(typecheck, fake.host);
    expect(fake.stderr).toEqual([
      `[heavy] typecheck: run systemctl --user reset-failed ${fake.unitOf()}.scope to clear it`,
    ]);
  });

  test("an unreadable scope is stopped anyway, never reset, and reported as unconfirmed", async () => {
    const fake = fakeHost({ showFails: true, exit: { kind: "code", code: 2 } });
    expect(await runHeavyCommand(typecheck, fake.host)).toEqual({ kind: "code", code: 2 });
    const unit = fake.unitOf();
    expect(fake.events).toEqual(["acquire 0", "spawn", "publish", "exit", `stop ${unit}.scope`, "release"]);
    expect(fake.stderr).toEqual([
      `[heavy] typecheck: could not confirm scope ${unit} stopped (systemctl show exited 1)`,
    ]);
  });

  test("a cleanup that throws is reported and keeps the workload's exit and the release", async () => {
    const fake = fakeHost({ throwOnShow: true, exit: { kind: "code", code: 5 } });
    expect(await runHeavyCommand(typecheck, fake.host)).toEqual({ kind: "code", code: 5 });
    expect(fake.stderr).toEqual(["[heavy] typecheck: scope cleanup failed: spawn EACCES"]);
    expect(fake.events.at(-1)).toBe("release");
  });
});

describe("signals", () => {
  test("a forwarded signal the command ignores stops its scope once the grace runs out", async () => {
    const fake = fakeHost({ manualExit: true, afterExit: INACTIVE });
    const result = runHeavyCommand(typecheck, fake.host);
    await settle(() => fake.events.includes("publish"));
    fake.signal("SIGTERM");
    fake.elapseGrace();
    await settle(() => fake.events.some((event) => event.startsWith("stop ")));
    fake.exit({ kind: "signal", signal: "SIGKILL" });
    expect(await result).toEqual({ kind: "signal", signal: "SIGKILL" });
    expect(fake.events).toEqual([
      "acquire 0",
      "spawn",
      "publish",
      "kill SIGTERM",
      `stop ${fake.unitOf()}.scope`,
      "exit",
      "release",
    ]);
  });

  test("the scope a grace stop ended is not ended again when the command exits", async () => {
    const fake = fakeHost({
      manualExit: true,
      afterStop: { active: "failed", result: "timeout" },
      resetFails: true,
    });
    const result = runHeavyCommand(typecheck, fake.host);
    await settle(() => fake.events.includes("publish"));
    fake.signal("SIGTERM");
    fake.elapseGrace();
    await settle(() => fake.events.some((event) => event.startsWith("reset-failed ")));
    fake.exit({ kind: "signal", signal: "SIGKILL" });
    await result;
    const unit = fake.unitOf();
    expect(fake.events.slice(3)).toEqual([
      "kill SIGTERM",
      `stop ${unit}.scope`,
      `reset-failed ${unit}.scope`,
      "exit",
      "release",
    ]);
    expect(fake.stderr).toEqual([
      `[heavy] typecheck: run systemctl --user reset-failed ${unit}.scope to clear it`,
    ]);
  });

  test("a command that exits within the grace is not stopped twice", async () => {
    const fake = fakeHost({ manualExit: true, afterExit: ACTIVE });
    const result = runHeavyCommand(typecheck, fake.host);
    await settle(() => fake.events.includes("publish"));
    fake.signal("SIGINT");
    fake.signal("SIGINT");
    fake.exit({ kind: "signal", signal: "SIGINT" });
    await result;
    fake.elapseGrace();
    await Bun.sleep(0);
    expect(fake.events).toEqual([
      "acquire 0",
      "spawn",
      "publish",
      "kill SIGINT",
      "kill SIGINT",
      "exit",
      `stop ${fake.unitOf()}.scope`,
      "release",
    ]);
  });
});

describe("admission", () => {
  const orphan: Holder = {
    pid: 41,
    unit: "lando-heavy-gate-pr-41-zzz",
    workloadPid: 42,
    worktree: "core4-other",
    label: "gate-pr",
    command: "bun run gate:pr:steps",
    startedAt: 0,
  };

  test("a scope left running by a dead wrapper is stopped, with one line, before the command starts", async () => {
    const fake = fakeHost({ previous: orphan, units: { [`${orphan.unit}.scope`]: ACTIVE } });
    await runHeavyCommand(typecheck, fake.host);
    expect(fake.events.slice(0, 3)).toEqual(["acquire 0", `stop ${orphan.unit}.scope`, "spawn"]);
    expect(fake.stderr).toEqual([
      `[heavy] typecheck: stopped scope ${orphan.unit} of gate-pr, whose wrapper (pid 41) is gone`,
    ]);
  });

  test("a previous holder whose scope already ended needs nothing", async () => {
    const fake = fakeHost({ previous: orphan });
    await runHeavyCommand(typecheck, fake.host);
    expect(fake.events).toEqual(["acquire 0", "spawn", "publish", "exit", "release"]);
    expect(fake.stderr).toEqual([]);
  });

  test("joining a running pool keeps its budget and names the overrides it ignored", async () => {
    const running: Budget = { slots: 1, memoryMax: 20 * GIB, swapMax: 0 };
    const fake = fakeHost({
      env: { PATH: "/usr/bin", [HEAVY_ENV.memoryMax]: "28G" },
      recorded: running,
      active: true,
    });
    await runHeavyCommand(typecheck, fake.host);
    expect(fake.spawned[0]?.command).toContain(`MemoryMax=${20 * GIB}`);
    expect(fake.spawned[0]?.command).toContain("MemorySwapMax=0");
    expect(fake.stderr).toHaveLength(1);
    for (const part of [HEAVY_ENV.memoryMax, "ignored", "MemoryMax=20.0G", "until it is idle"])
      expect(fake.stderr[0]).toContain(part);
  });
});

describe("rerunSelf", () => {
  const self = {
    execPath: "/usr/bin/bun",
    execArgv: ["--smol", "--inspect=0"],
    argv: ["/usr/bin/bun", "/repo/scripts/test-affected.ts", "--run"],
  };

  test("re-runs this process with its runtime flags inside a capped scope", async () => {
    const fake = fakeHost({ self });
    expect(await rerunSelf("test-affected", fake.host)).toEqual({ kind: "code", code: 0 });
    const command = fake.spawned[0]?.command ?? [];
    expect(command.slice(command.indexOf("--") + 1)).toEqual([
      "/usr/bin/bun",
      "--smol",
      "--inspect=0",
      "/repo/scripts/test-affected.ts",
      "--run",
    ]);
    expect(fake.spawned[0]?.env[HEAVY_ENV.held]).toBe("0");
  });

  test.each([
    ["CI", { CI: "1" }],
    ["a held slot", { [HEAVY_ENV.held]: "0" }],
  ])("under %s it returns nothing and runs nothing, so the caller runs in place", (_name, env) => {
    const fake = fakeHost({ self, env });
    expect(rerunSelf("test-affected", fake.host)).toBeUndefined();
    expect(fake.spawned).toEqual([]);
  });
});
