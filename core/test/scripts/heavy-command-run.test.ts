import { describe, expect, test } from "bun:test";
import {
  type Holder,
  holderDescription,
  parseUnits,
  scopeUnit,
} from "../../../scripts/heavy-command-ledger.ts";
import type { Exclusive, Pool } from "../../../scripts/heavy-command-lock.ts";
import { HEAVY_ENV } from "../../../scripts/heavy-command-plan.ts";
import {
  type Exit,
  type HeavyHost,
  type Workload,
  rerunSelf,
  runHeavyCommand,
} from "../../../scripts/heavy-command-run.ts";
import type { CgroupState } from "../../../scripts/heavy-command-scope.ts";

const GIB = 1024 ** 3;
/** A 32 GiB host shares 24 GiB; a local tsc build and a unit shard each reserve 6. */
const MEM_TOTAL = 32 * GIB;
const SLICE_CGROUP = "/user.slice/user-1000.slice/user@1000.service/lando.slice/lando-heavy.slice";

interface UnitState {
  active: string;
  result: string;
  cgroup: CgroupState;
  /** Empty once systemd forgets a cgroup it could not remove. */
  controlGroup: string;
}

interface FakeUnit extends UnitState {
  readonly id: string;
  readonly description: string;
  readonly memoryMax: string;
  readonly path: string;
  process: FakeProcess | undefined;
}

/** How a workload behaves. Its scope's state after the main process exits defaults to gone. */
interface Behavior {
  /** Exits on its own with this; otherwise it runs until killed or the test ends it. */
  readonly exit?: Exit;
  readonly afterExit?: "gone" | "daemon" | Omit<UnitState, "active" | "controlGroup">;
  /** Ignores SIGINT, SIGTERM, and SIGHUP. */
  readonly ignoresTerm?: boolean;
  /** Survives even SIGKILL, like a process stuck in the kernel. */
  readonly stuck?: boolean;
  /** Takes a few turns of the event loop to die once signalled, as a real process does. */
  readonly slowDeath?: boolean;
}

interface FakeProcess {
  readonly pid: number;
  readonly command: readonly string[];
  readonly env: HeavyHost["env"];
  alive: boolean;
  readonly exit: (exit: Exit) => void;
  readonly signal: (signal: NodeJS.Signals) => void;
}

/**
 * One fake machine shared by every wrapper in a test: a systemd user manager whose transient
 * scopes are the ledger, the pool mutex and ready markers, processes, and a clock. Wrappers are
 * real `runHeavyCommand` calls, so admission runs exactly as it does on a host.
 */
const world = (
  options: {
    readonly version?: number;
    readonly managerDown?: boolean;
    readonly sliceFails?: boolean;
    /** systemd-run exits with an error, hangs, or hangs even through SIGKILL. */
    readonly createFails?: "exit" | "hang" | "stuck";
    /** The first systemd-run spawn throws, as Bun.spawn does when the process cannot be created. */
    readonly spawnFailsOnce?: boolean;
    /** The first command whose argv includes this never returns, whatever its timeout. */
    readonly hangsOnce?: string;
    readonly stopHangs?: boolean;
    readonly resetFails?: boolean;
    readonly ledgerFails?: number;
    readonly unitShowFails?: boolean;
    readonly unitShowThrows?: boolean;
    readonly busyRounds?: number;
  } = {},
) => {
  const units = new Map<string, FakeUnit>();
  const events: string[] = [];
  const ready = new Set<string>();
  const live = new Map<number, string>();
  const heldSleeps: (() => void)[] = [];
  let now = 0;
  let nextPid = 5000;
  let ledgerFails = options.ledgerFails ?? 0;
  let busyRounds = options.busyRounds ?? 0;
  let spawnFailsOnce = options.spawnFailsOnce ?? false;
  let hangsOnce = options.hangsOnce;
  const pendingStops = new Set<string>();
  /** Each slice cap set, with how many events had happened by then. */
  const sliceCaps: { readonly args: string; readonly after: number }[] = [];
  let tail: Promise<void> = Promise.resolve();

  const block = (unit: FakeUnit | undefined, id: string): string =>
    unit === undefined
      ? `Id=${id}\nLoadState=not-found\nActiveState=inactive\nResult=success\nDescription=${id}\nMemoryMax=infinity\nControlGroup=\nSlice=\n`
      : [
          `Id=${unit.id}`,
          "LoadState=loaded",
          `ActiveState=${unit.active}`,
          `Result=${unit.result}`,
          `Description=${unit.description}`,
          `MemoryMax=${unit.memoryMax}`,
          `ControlGroup=${unit.controlGroup}`,
          "Slice=lando-heavy.slice",
          "",
        ].join("\n");

  const settle = (
    unit: FakeUnit,
    state: Omit<UnitState, "active" | "controlGroup"> & { active?: string },
  ) => {
    if (state.active === undefined && state.cgroup === "empty" && state.result === "success") {
      units.delete(unit.id);
      return;
    }
    Object.assign(unit, { active: state.active ?? "failed", controlGroup: "", ...state });
  };

  /** systemd stopping a scope: SIGTERM, then SIGKILL once TimeoutStopSec passes, which fails it. */
  const stopUnit = (id: string): void => {
    const unit = units.get(id);
    if (unit === undefined) return;
    unit.active = "deactivating";
    const process = unit.process;
    if (process?.alive) process.signal("SIGTERM");
    if (process?.alive) {
      process.signal("SIGKILL");
      if (!process.alive) settle(unit, { result: "timeout", cgroup: "empty" });
      return;
    }
    units.delete(id);
  };

  const spawnProcess = (
    command: readonly string[],
    env: HeavyHost["env"],
    unit: string | undefined,
    behavior: Behavior,
  ): { readonly process: FakeProcess; readonly workload: Workload } => {
    let resolve: (exit: Exit) => void = () => {};
    const exited = new Promise<Exit>((done) => {
      resolve = done;
    });
    const process: FakeProcess = {
      pid: nextPid++,
      command,
      env,
      alive: true,
      exit: (exit: Exit) => {
        if (!process.alive) return;
        process.alive = false;
        events.push(`exit ${process.pid}`);
        const scope = unit === undefined ? undefined : units.get(unit);
        // A scope being stopped settles as the stop leaves it.
        if (scope !== undefined && scope.active === "active") {
          scope.process = undefined;
          const after = behavior.afterExit ?? "gone";
          if (after === "gone") units.delete(scope.id);
          else if (after !== "daemon") settle(scope, after);
        }
        resolve(exit);
      },
      signal: (signal: NodeJS.Signals) => {
        events.push(`kill ${process.pid} ${signal}`);
        if (!process.alive) return;
        if (signal === "SIGKILL" ? behavior.stuck : behavior.ignoresTerm) return;
        if (!behavior.slowDeath) return process.exit({ kind: "signal", signal });
        const turns = async () => {
          for (let turn = 0; turn < 5; turn++) await new Promise((done) => setImmediate(done));
          process.exit({ kind: "signal", signal });
        };
        void turns();
      },
    };
    if (behavior.exit !== undefined) {
      const exit = behavior.exit;
      setImmediate(() => process.exit(exit));
    }
    return { process, workload: { pid: process.pid, kill: process.signal, exited } };
  };

  const systemctl = (args: readonly string[]): { code: number; stdout: string } => {
    const [, , verb, ...rest] = args;
    if (verb === "show" && rest[0] === "--property=Version")
      return options.managerDown ? { code: 1, stdout: "" } : { code: 0, stdout: "Version=255.4-1\n" };
    if (verb === "set-property") {
      sliceCaps.push({ args: rest.join(" "), after: events.length });
      return { code: options.sliceFails ? 1 : 0, stdout: "" };
    }
    if (verb === "show" && rest[0] === "lando-heavy-*.scope") {
      for (const id of pendingStops) stopUnit(id);
      pendingStops.clear();
      if (ledgerFails > 0) {
        ledgerFails--;
        return { code: 1, stdout: "" };
      }
      return { code: 0, stdout: [...units.values()].map((unit) => block(unit, unit.id)).join("\n") };
    }
    if (verb === "show" && rest[0] === "lando-heavy.slice") return { code: 0, stdout: `${SLICE_CGROUP}\n` };
    if (verb === "show") {
      if (options.unitShowThrows) throw new Error("spawn EACCES");
      if (options.unitShowFails) return { code: 1, stdout: "" };
      return { code: 0, stdout: block(units.get(rest[0] ?? ""), rest[0] ?? "") };
    }
    if (verb === "stop" && rest[0] === "--no-block") {
      events.push(`stop --no-block ${rest[1]}`);
      const unit = units.get(rest[1] ?? "");
      if (unit !== undefined) unit.active = "deactivating";
      pendingStops.add(rest[1] ?? "");
      return { code: 0, stdout: "" };
    }
    if (verb === "stop") {
      events.push(`stop ${rest[0]}`);
      if (options.stopHangs) {
        const unit = units.get(rest[0] ?? "");
        if (unit !== undefined) unit.active = "deactivating";
        return { code: -1, stdout: "" };
      }
      stopUnit(rest[0] ?? "");
      return { code: 0, stdout: "" };
    }
    if (verb === "reset-failed") {
      events.push(`reset-failed ${rest[0]}`);
      if (options.resetFails) return { code: 1, stdout: "" };
      if (units.get(rest[0] ?? "")?.active === "failed") units.delete(rest[0] ?? "");
      return { code: 0, stdout: "" };
    }
    throw new Error(`unexpected systemctl ${args.join(" ")}`);
  };

  const pool: Pool = {
    exclusive: async <T>(round: () => Promise<T>): Promise<Exclusive<T>> => {
      if (busyRounds > 0) {
        busyRounds--;
        return { kind: "busy" };
      }
      const previous = tail;
      let release: () => void = () => {};
      tail = new Promise((done) => {
        release = done;
      });
      await previous;
      try {
        return { kind: "held", value: await round() };
      } finally {
        release();
      }
    },
    readyPath: (unit) => `/pool/${unit}.ready`,
    isReady: (unit) => ready.has(unit),
    forget: (unit) => void ready.delete(unit),
    sweep: (loaded) => {
      for (const unit of ready) if (!loaded.has(unit)) ready.delete(unit);
    },
  };

  /** A wrapper process: a host whose `pid` is live while the test says so. */
  const host = (input: {
    readonly pid: number;
    readonly env?: HeavyHost["env"];
    readonly behavior?: Behavior;
    readonly missing?: readonly string[];
    readonly self?: HeavyHost["self"];
  }) => {
    live.set(input.pid, `${input.pid}00`);
    const stderr: string[] = [];
    const spawned: FakeProcess[] = [];
    const listeners: ((signal: NodeJS.Signals) => void)[] = [];
    const behavior = input.behavior ?? { exit: { kind: "code", code: 0 } };
    const value: HeavyHost = {
      platform: "linux",
      env: input.env ?? { PATH: "/usr/bin" },
      cwd: `/work/wt-${input.pid}`,
      pid: input.pid,
      pidStart: `${input.pid}00`,
      self: input.self ?? { execPath: "/usr/bin/bun", execArgv: [], argv: ["/usr/bin/bun", "script.ts"] },
      which: (name) => (input.missing?.includes(name) ? null : `/usr/bin/${name}`),
      memTotal: () => MEM_TOTAL,
      pool: () => pool,
      run: async (command) => {
        await Promise.resolve();
        if (hangsOnce !== undefined && command.includes(hangsOnce)) {
          hangsOnce = undefined;
          events.push(`hang ${command.slice(1).join(" ")}`);
          return new Promise(() => {});
        }
        if (command[0] === "/usr/bin/systemd-run" && command[1] === "--version")
          return { code: 0, stdout: `systemd ${options.version ?? 255} (255.4-1)\n` };
        if (command[0] === "/usr/bin/systemctl") return systemctl(command);
        throw new Error(`unexpected command ${command.join(" ")}`);
      },
      spawn: (command, env) => {
        if (command[0] !== "/usr/bin/systemd-run") {
          events.push(`spawn ${input.pid} ${command.join(" ")}`);
          const { process, workload } = spawnProcess(command, env, undefined, behavior);
          spawned.push(process);
          return workload;
        }
        if (spawnFailsOnce) {
          spawnFailsOnce = false;
          throw new Error("spawn EAGAIN");
        }
        const unit = command.find((arg) => arg.startsWith("--unit="))?.slice("--unit=".length) ?? "";
        const description =
          command.find((arg) => arg.startsWith("--description="))?.slice("--description=".length) ?? "";
        const property = (name: string) =>
          command.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? "infinity";
        // After the gate's ready file, owner pid, and owner start time.
        const workloadCommand = command.slice(command.indexOf("--") + 8);
        events.push(`scope ${input.pid} ${workloadCommand.join(" ")}`);
        if (options.createFails === "exit" || units.has(`${unit}.scope`)) {
          const { process, workload } = spawnProcess(command, env, undefined, {
            exit: { kind: "code", code: 1 },
          });
          spawned.push(process);
          return workload;
        }
        if (options.createFails === "hang" || options.createFails === "stuck") {
          const stuck = options.createFails === "stuck";
          const { process, workload } = spawnProcess(command, env, undefined, { stuck, slowDeath: true });
          spawned.push(process);
          return workload;
        }
        const id = `${unit}.scope`;
        const path = `${SLICE_CGROUP}/${id}`;
        const { process, workload } = spawnProcess(workloadCommand, env, id, behavior);
        units.set(id, {
          id,
          active: "active",
          result: "success",
          description,
          memoryMax: property("MemoryMax"),
          cgroup: "populated",
          controlGroup: path,
          path,
          process,
        });
        ready.add(unit);
        spawned.push(process);
        return workload;
      },
      processStart: (pid) => live.get(pid),
      cgroup: (path) => [...units.values()].find((unit) => unit.path === path)?.cgroup ?? "empty",
      onSignal: (listener) => {
        listeners.push(listener);
        return () => void listeners.splice(listeners.indexOf(listener), 1);
      },
      clock: {
        now: () => now,
        // Short sleeps pass at once; the signal grace and the SIGKILL wait wait for the test.
        sleep: (ms) => {
          if (ms >= 5_000) return new Promise((done) => heldSleeps.push(() => done()));
          now += ms;
          return new Promise((done) => setImmediate(done));
        },
      },
      stderr: (line) => void stderr.push(line),
    };
    return {
      host: value,
      stderr,
      spawned,
      signal: (signal: NodeJS.Signals) => {
        for (const listener of [...listeners]) listener(signal);
      },
      dies: () => void live.delete(input.pid),
    };
  };

  return {
    units,
    events,
    ready,
    sliceCaps,
    host,
    /** Adds a loaded unit, as another wrapper or an older run left it. */
    addUnit: (input: {
      readonly id: string;
      readonly holder?: Holder;
      readonly memoryMax?: number | undefined;
      readonly state?: Partial<UnitState>;
    }) => {
      const path = `${SLICE_CGROUP}/${input.id}`;
      units.set(input.id, {
        id: input.id,
        active: "active",
        result: "success",
        cgroup: "populated",
        controlGroup: path,
        path,
        description: input.holder === undefined ? "other" : holderDescription(input.holder),
        memoryMax: input.memoryMax === undefined ? "infinity" : `${input.memoryMax}`,
        process: undefined,
        ...input.state,
      });
    },
    elapseHeld: () => {
      for (const done of heldSleeps.splice(0)) done();
    },
    ledger: () => parseUnits([...units.values()].map((unit) => block(unit, unit.id)).join("\n")),
  };
};

const settle = async (until: () => boolean): Promise<void> => {
  for (let turn = 0; turn < 2_000 && !until(); turn++) await new Promise((done) => setImmediate(done));
  expect(until()).toBe(true);
};

const tscBuild = { label: "typecheck-tsc", command: ["tsc", "-b", "--builders", "1"] } as const;
const shard = {
  label: "test-unit-shard",
  command: ["bun", "scripts/test-shards.ts", "--run", "1/4"],
} as const;
/** A unit another wrapper owns: pid 41, started at 4100 unless a test says otherwise. */
const owned = (label: string, start = "4100") => `${scopeUnit(label, { pid: 41, start }, "zzz")}.scope`;
/** A synthetic holder that leaves less room than a tsc build needs unless a test says otherwise. */
const holder = (overrides: Partial<Holder>): Holder => ({
  reserve: 20 * GIB,
  worktree: "wt-other",
  label: "typecheck-tsc",
  command: "tsc -b",
  startedAt: 0,
  ...overrides,
});
const unitOf = (process: FakeProcess | undefined) => process?.env[HEAVY_ENV.held];

describe("passing through and running uncapped", () => {
  test.each([
    ["CI", { CI: "1" }],
    ["a nested heavy command", { [HEAVY_ENV.held]: "lando-heavy-gate-pr-1-a" }],
  ] as const)("under %s it runs without systemd and preserves the environment", async (_name, env) => {
    const { command } = tscBuild;
    const machine = world();
    const wrapper = machine.host({ pid: 77, env, behavior: { exit: { kind: "code", code: 3 } } });
    expect(await runHeavyCommand(tscBuild, wrapper.host)).toEqual({ kind: "code", code: 3 });
    expect(wrapper.spawned.map(({ command, env }) => ({ command, env }))).toEqual([{ command, env }]);
    expect({ events: machine.events, stderr: wrapper.stderr }).toEqual({
      events: [`spawn 77 ${command.join(" ")}`, "exit 5000"],
      stderr: [],
    });
  });

  test.each([
    ["passing through", { CI: "1" }],
    ["limited", { PATH: "/usr/bin" }],
  ])("a missing command prints a shell-style line and exits 127 when %s", async (_name, env) => {
    const machine = world();
    const wrapper = machine.host({ pid: 77, env, missing: ["tsc"] });
    expect(await runHeavyCommand(tscBuild, wrapper.host)).toEqual({ kind: "code", code: 127 });
    expect({ stderr: wrapper.stderr, events: machine.events }).toEqual({
      stderr: ["heavy-command: tsc: command not found"],
      events: [],
    });
  });

  test.each(["flock", "systemd-run", "systemctl"])(
    "without %s it says so and runs uncapped, marked as held",
    async (tool) => {
      const machine = world();
      const wrapper = machine.host({ pid: 77, missing: [tool] });
      await runHeavyCommand(tscBuild, wrapper.host);
      expect(wrapper.stderr).toEqual([
        `[heavy] typecheck-tsc: ${tool} is not installed, so it runs without the heavy-command pool or a memory cap`,
      ]);
      expect(wrapper.spawned.map((process) => [process.command, unitOf(process)])).toEqual([
        [["tsc", "-b", "--builders", "1"], "uncapped"],
      ]);
    },
  );
});

describe("a capped run", () => {
  test("runs in a capped scope named for its wrapper, whose Description is its reservation, and leaves nothing loaded", async () => {
    const machine = world();
    const wrapper = machine.host({ pid: 77, behavior: {} });
    const result = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => wrapper.spawned.length === 1);
    const [unit] = machine.ledger();
    expect(unit?.owner).toEqual({ pid: 77, start: "7700" });
    expect(unit?.holder).toEqual({
      reserve: 6 * GIB,
      worktree: "wt-77",
      label: "typecheck-tsc",
      command: "tsc -b --builders 1",
      startedAt: 0,
    });
    expect(unit?.memoryMax).toBe(Math.ceil(6 * GIB * 1.4));
    wrapper.spawned[0]?.exit({ kind: "code", code: 4 });
    expect(await result).toEqual({ kind: "code", code: 4 });
    const [workload] = wrapper.spawned;
    expect(workload?.command).toEqual(["tsc", "-b", "--builders", "1"]);
    expect(unitOf(workload)).toBe(unit?.id.replace(/\.scope$/, ""));
    expect({ units: machine.units.size, ready: machine.ready.size, stderr: wrapper.stderr }).toEqual({
      units: 0,
      ready: 0,
      stderr: [],
    });
  });

  test("caps the slice's memory at the shared budget before each launch and never caps its swap below a running scope's", async () => {
    const machine = world();
    machine.addUnit({ id: owned("test-unit-shard"), holder: holder({ reserve: 6 * GIB }) });
    machine.host({ pid: 41 });
    await runHeavyCommand(tscBuild, machine.host({ pid: 77 }).host);
    const [cap, ...more] = machine.sliceCaps;
    expect(more).toEqual([]);
    const properties = Object.fromEntries(
      (cap?.args.split(" ") ?? []).flatMap((arg) => {
        const [key, value] = arg.split("=");
        return value === undefined ? [] : [[key, value]];
      }),
    );
    expect(properties).toEqual({ MemoryMax: `${24 * GIB}`, MemorySwapMax: "infinity" });
    expect(cap?.after).toBe(machine.events.indexOf("scope 77 tsc -b --builders 1"));
  });

  test.each([
    ["255", 255, true],
    ["253", 253, false],
  ])("on systemd %s, --expand-environment=no is passed: %p", async (_name, version, literal) => {
    const machine = world({ version });
    const spawned: (readonly string[])[] = [];
    const wrapper = machine.host({ pid: 77 });
    const spawn = wrapper.host.spawn;
    await runHeavyCommand(tscBuild, {
      ...wrapper.host,
      spawn: (command, env) => {
        spawned.push(command);
        return spawn(command, env);
      },
    });
    expect(spawned[0]?.includes("--expand-environment=no")).toBe(literal);
  });

  test("without a reachable user manager it says so and runs uncapped, holding nothing", async () => {
    const machine = world({ managerDown: true });
    const wrapper = machine.host({ pid: 77 });
    expect(await runHeavyCommand(tscBuild, wrapper.host)).toEqual({ kind: "code", code: 0 });
    expect(wrapper.stderr).toEqual([
      "[heavy] typecheck-tsc: systemctl --user cannot reach a user manager, so it runs without the heavy-command pool or a memory cap",
    ]);
    expect(wrapper.spawned.map((process) => [process.command, unitOf(process)])).toEqual([
      [["tsc", "-b", "--builders", "1"], "uncapped"],
    ]);
  });

  test("when systemd-run cannot start the scope, it exits 125 and never runs the command", async () => {
    const machine = world({ createFails: "exit" });
    const wrapper = machine.host({ pid: 77, behavior: { exit: { kind: "code", code: 6 } } });
    expect(await runHeavyCommand(tscBuild, wrapper.host)).toEqual({ kind: "code", code: 125 });
    expect(machine.events.filter((event) => event.startsWith("spawn"))).toEqual([]);
    expect(wrapper.stderr).toHaveLength(1);
    expect(wrapper.stderr[0]).toMatch(
      /^\[heavy\] typecheck-tsc: could not start scope lando-heavy-typecheck-tsc-77-7700-\w+: systemd-run ended \(exit 1\) before the command started\. The command did not run; any error systemd-run printed is above\.$/,
    );
  });

  test("when the slice cannot be capped, it exits 125 without launching anything", async () => {
    const machine = world({ sliceFails: true });
    const wrapper = machine.host({ pid: 77 });
    expect(await runHeavyCommand(tscBuild, wrapper.host)).toEqual({ kind: "code", code: 125 });
    expect(machine.events.filter((event) => event.startsWith("scope") || event.startsWith("spawn"))).toEqual(
      [],
    );
    expect(wrapper.stderr[0]).toContain(
      ": systemctl set-property lando-heavy.slice exited 1. The command did not run",
    );
  });

  test("a launcher that cannot be spawned at all exits 125 and leaves the pool to the next command", async () => {
    const machine = world({ spawnFailsOnce: true });
    const wrapper = machine.host({ pid: 77 });
    expect(await runHeavyCommand(tscBuild, wrapper.host)).toEqual({ kind: "code", code: 125 });
    expect(wrapper.stderr).toEqual([
      expect.stringMatching(
        /^\[heavy\] typecheck-tsc: could not start scope lando-heavy-typecheck-tsc-77-7700-\w+: systemd-run could not be spawned: spawn EAGAIN\. The command did not run/,
      ),
    ]);
    expect(machine.events).toEqual([]);
    expect(await runHeavyCommand(tscBuild, machine.host({ pid: 78 }).host)).toEqual({
      kind: "code",
      code: 0,
    });
    expect(machine.events).toEqual(["scope 78 tsc -b --builders 1", "exit 5000"]);
  });

  test("a user-manager probe that never returns reads as unreachable at its deadline, so it runs uncapped", async () => {
    const machine = world({ hangsOnce: "--property=Version" });
    const wrapper = machine.host({ pid: 77 });
    const result = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => machine.events.length === 1);
    machine.elapseHeld();
    expect(await result).toEqual({ kind: "code", code: 0 });
    expect(wrapper.stderr).toEqual([
      "[heavy] typecheck-tsc: systemctl --user cannot reach a user manager, so it runs without the heavy-command pool or a memory cap",
    ]);
    expect(wrapper.spawned.map((process) => [process.command, unitOf(process)])).toEqual([
      [["tsc", "-b", "--builders", "1"], "uncapped"],
    ]);
  });

  test("a slice cap that never returns fails the launch at its deadline and only then lets the next command in", async () => {
    const machine = world({ hangsOnce: "set-property" });
    const first = machine.host({ pid: 10 });
    const firstRun = runHeavyCommand(tscBuild, first.host);
    await settle(() => machine.events.length === 1);
    // A unit shard fits beside a tsc build, so only the mutex the first holds keeps it out.
    const second = machine.host({ pid: 20 });
    const secondRun = runHeavyCommand(shard, second.host);
    for (let turn = 0; turn < 100; turn++) await new Promise((done) => setImmediate(done));
    expect(machine.events).toEqual([
      expect.stringMatching(/^hang --user set-property --runtime lando-heavy\.slice /),
    ]);
    machine.elapseHeld();
    expect(await firstRun).toEqual({ kind: "code", code: 125 });
    expect(first.stderr).toEqual([
      expect.stringMatching(
        /: systemctl set-property lando-heavy\.slice exited -1\. The command did not run; any error systemd-run printed is above\.$/,
      ),
    ]);
    expect(await secondRun).toEqual({ kind: "code", code: 0 });
    expect(machine.events.slice(1)).toEqual(["scope 20 bun scripts/test-shards.ts --run 1/4", "exit 5000"]);
  });

  test("a launcher that never proves its scope running is killed and gone before the next admission, then it exits 125", async () => {
    const machine = world({ createFails: "hang" });
    const first = machine.host({ pid: 10 });
    const firstRun = runHeavyCommand(tscBuild, first.host);
    await settle(() => first.spawned.length === 1);
    const second = machine.host({ pid: 20, behavior: {} });
    const secondRun = runHeavyCommand(shard, second.host);
    expect(await firstRun).toEqual({ kind: "code", code: 125 });
    expect(first.stderr).toEqual([
      expect.stringMatching(/did not start within 30s; sending SIGKILL to pid 5000$/),
      expect.stringMatching(/: systemd-run did not start it within 30s\. The command did not run/),
    ]);
    const killed = machine.events.indexOf("exit 5000");
    const next = machine.events.findIndex((event) => event.startsWith("scope 20"));
    expect({ killed: killed >= 0, beforeNext: killed < next }).toEqual({ killed: true, beforeNext: true });
    second.spawned.at(-1)?.exit({ kind: "code", code: 0 });
    await secondRun;
  });

  test("a launcher that survives SIGKILL is waited on only for a bounded time", async () => {
    const machine = world({ createFails: "stuck" });
    const wrapper = machine.host({ pid: 77 });
    const result = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => wrapper.stderr.length === 1);
    machine.elapseHeld();
    expect(await result).toEqual({ kind: "code", code: 125 });
    expect(wrapper.stderr.at(-1)).toContain(
      "systemd-run did not start it within 30s and outlived SIGKILL. The command did not run",
    );
  });

  test("a signal while the scope is starting ends it without running the command", async () => {
    const machine = world({ createFails: "hang" });
    const wrapper = machine.host({ pid: 77 });
    const result = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => wrapper.spawned.length === 1);
    wrapper.signal("SIGINT");
    expect(await result).toEqual({ kind: "signal", signal: "SIGINT" });
    expect(machine.events.filter((event) => event.startsWith("spawn"))).toEqual([]);
  });
});

describe("admission by reserved memory", () => {
  test("two reservations over half the budget serialize: the second waits, naming the first, then runs", async () => {
    const machine = world();
    const env = { [HEAVY_ENV.memoryMax]: "15G" };
    const first = machine.host({ pid: 10, env, behavior: {} });
    const firstRun = runHeavyCommand(tscBuild, first.host);
    await settle(() => first.spawned.length === 1);
    const second = machine.host({ pid: 20, env });
    const secondRun = runHeavyCommand(tscBuild, second.host);
    await settle(() => second.stderr.length > 0);
    expect(second.stderr[0]).toBe(
      "[heavy] typecheck-tsc is waiting for 15.0G of 24.0G: 15.0G reserved by typecheck-tsc (pid 10 in wt-10: tsc -b --builders 1, 0s)",
    );
    expect(second.spawned).toEqual([]);
    first.spawned[0]?.exit({ kind: "code", code: 0 });
    await Promise.all([firstRun, secondRun]);
    expect(machine.events.filter((event) => !event.startsWith("kill"))).toEqual([
      "scope 10 tsc -b --builders 1",
      "exit 5000",
      "scope 20 tsc -b --builders 1",
      "exit 5001",
    ]);
  });

  test.each([
    ["a unit shard", shard],
    ["another tsc build", tscBuild],
  ] as const)("%s fits beside a tsc build and runs at the same time", async (_name, beside) => {
    const machine = world();
    const a = machine.host({ pid: 10, behavior: {} });
    const b = machine.host({ pid: 20, behavior: {} });
    const runs = [runHeavyCommand(tscBuild, a.host), runHeavyCommand(beside, b.host)];
    await settle(() => machine.units.size === 2);
    expect([...a.stderr, ...b.stderr]).toEqual([]);
    for (const process of [...a.spawned, ...b.spawned]) process.exit({ kind: "code", code: 0 });
    await Promise.all(runs);
  });

  test("a cap override cannot push reservations past the budget: it raises the reservation and waits", async () => {
    const machine = world();
    const running = machine.host({ pid: 10, behavior: {} });
    const runningShard = runHeavyCommand(shard, running.host);
    await settle(() => running.spawned.length === 1);
    const big = machine.host({
      pid: 20,
      env: { PATH: "/usr/bin", [HEAVY_ENV.memoryMax]: "18.5G" },
      behavior: {},
    });
    const bigRun = runHeavyCommand(tscBuild, big.host);
    await settle(() => big.stderr.length > 0);
    expect(big.stderr[0]).toStartWith(
      "[heavy] typecheck-tsc is waiting for 18.5G of 24.0G: 6.0G reserved by test-unit-shard",
    );
    running.spawned[0]?.exit({ kind: "code", code: 0 });
    await settle(() => big.spawned.length === 1);
    const [unit] = machine.ledger();
    expect({ reserve: unit?.holder?.reserve, memoryMax: unit?.memoryMax }).toEqual({
      reserve: 18.5 * GIB,
      memoryMax: 18.5 * GIB,
    });
    big.spawned[0]?.exit({ kind: "code", code: 0 });
    await Promise.all([runningShard, bigRun]);
  });

  test("a label never measured reserves the whole budget, so it waits even for a unit shard", async () => {
    const machine = world();
    machine.addUnit({
      id: owned("test-unit-shard"),
      holder: holder({ reserve: 6 * GIB, label: "test-unit-shard" }),
    });
    machine.host({ pid: 41 });
    const wrapper = machine.host({ pid: 20 });
    const run = runHeavyCommand({ label: "test-unit", command: ["bun", "test"] }, wrapper.host);
    await settle(() => wrapper.stderr.length > 0);
    expect(wrapper.stderr[0]).toStartWith(
      "[heavy] test-unit is waiting for 24.0G of 24.0G: 6.0G reserved by test-unit-shard",
    );
    machine.units.clear();
    await run;
  });

  test.each([
    [
      "its MemoryMax when its holder is unreadable",
      20 * GIB,
      "20.0G reserved by lando-heavy-odd-1-a.scope (holder unknown)",
    ],
    [
      "the whole budget when its cap is unreadable too",
      undefined,
      "24.0G reserved by lando-heavy-odd-1-a.scope (holder unknown)",
    ],
  ])("a foreign unit reserves %s", async (_name, memoryMax, reserved) => {
    const machine = world();
    machine.addUnit({ id: "lando-heavy-odd-1-a.scope", memoryMax });
    const wrapper = machine.host({ pid: 20 });
    const run = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => wrapper.stderr.length > 0);
    expect(wrapper.stderr[0]).toBe(`[heavy] typecheck-tsc is waiting for 6.0G of 24.0G: ${reserved}`);
    machine.units.clear();
    await run;
  });

  test("a scope whose wrapper is gone is stopped once, with one line, and reserves until it is gone", async () => {
    const machine = world();
    const orphan = owned("gate-pr");
    machine.addUnit({ id: orphan, holder: holder({ label: "gate-pr" }) });
    const wrapper = machine.host({ pid: 20 });
    await runHeavyCommand(tscBuild, wrapper.host);
    expect(machine.events.slice(0, 2)).toEqual([`stop --no-block ${orphan}`, "scope 20 tsc -b --builders 1"]);
    expect(wrapper.stderr).toEqual([
      `[heavy] typecheck-tsc: stopping scope ${orphan} of gate-pr, whose wrapper (pid 41) is gone; its reservation lasts until the scope is gone`,
      "[heavy] typecheck-tsc is waiting for 6.0G of 24.0G: 20.0G reserved by gate-pr (pid 41 in wt-other: tsc -b, 0s)",
    ]);
  });

  test("a reused pid is not mistaken for the wrapper that started a scope", async () => {
    const machine = world();
    const orphan = owned("typecheck-tsc", "999");
    machine.addUnit({ id: orphan, holder: holder({}) });
    machine.host({ pid: 41 });
    const wrapper = machine.host({ pid: 20 });
    await runHeavyCommand(tscBuild, wrapper.host);
    expect(machine.events[0]).toBe(`stop --no-block ${orphan}`);
  });

  test("a failed scope keeps its reservation while its cgroup holds processes, and is reset once it is empty", async () => {
    const machine = world();
    const failed = owned("typecheck-tsc");
    machine.addUnit({
      id: failed,
      holder: holder({}),
      state: { active: "failed", result: "timeout", cgroup: "populated" },
    });
    const wrapper = machine.host({ pid: 20 });
    const run = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => wrapper.stderr.length > 0);
    expect(wrapper.stderr[0]).toContain(
      "20.0G reserved by typecheck-tsc (pid 41 in wt-other: tsc -b, 0s, failed)",
    );
    expect(machine.events).toEqual([]);
    const unit = machine.units.get(failed);
    if (unit !== undefined) unit.cgroup = "empty";
    await run;
    expect(machine.events[0]).toBe(`reset-failed ${failed}`);
  });

  test("a failed scope whose cgroup systemd forgot is found through its slice", async () => {
    const machine = world();
    const failed = owned("typecheck-tsc");
    machine.addUnit({
      id: failed,
      holder: holder({}),
      state: { active: "failed", result: "oom-kill", controlGroup: "", cgroup: "populated" },
    });
    const wrapper = machine.host({ pid: 20 });
    const run = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => wrapper.stderr.length > 0);
    expect(machine.events).toEqual([]);
    const unit = machine.units.get(failed);
    if (unit !== undefined) unit.cgroup = "empty";
    await run;
    expect(machine.events[0]).toBe(`reset-failed ${failed}`);
  });

  test("a failed scope whose wrapper is alive is left to that wrapper", async () => {
    const machine = world();
    const failed = owned("typecheck-tsc");
    machine.addUnit({
      id: failed,
      holder: holder({}),
      state: { active: "failed", result: "oom-kill", cgroup: "empty" },
    });
    machine.host({ pid: 41 });
    const wrapper = machine.host({ pid: 20 });
    const run = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => wrapper.stderr.length > 0);
    expect(machine.events).toEqual([]);
    machine.units.clear();
    await run;
  });

  test("an unreadable ledger reserves everything until it can be read", async () => {
    const machine = world({ ledgerFails: 2 });
    const wrapper = machine.host({ pid: 20 });
    await runHeavyCommand(tscBuild, wrapper.host);
    expect(wrapper.stderr).toEqual([
      "[heavy] typecheck-tsc is waiting: cannot read the lando-heavy scopes (systemctl show exited 1)",
    ]);
  });

  test("a busy pool lock is reported, then admission proceeds", async () => {
    const machine = world({ busyRounds: 1 });
    const wrapper = machine.host({ pid: 20 });
    await runHeavyCommand(tscBuild, wrapper.host);
    expect(wrapper.stderr).toEqual(["[heavy] typecheck-tsc is waiting for the heavy-command pool lock"]);
  });

  test("ready markers of scopes no longer loaded are swept", async () => {
    const machine = world();
    machine.ready.add("lando-heavy-typecheck-41-zzz");
    await runHeavyCommand(tscBuild, machine.host({ pid: 20 }).host);
    expect(machine.ready.size).toBe(0);
  });
});

describe("ending a scope", () => {
  test("a daemon the command left is stopped with its scope before the wrapper returns", async () => {
    const machine = world();
    const wrapper = machine.host({
      pid: 77,
      behavior: { exit: { kind: "code", code: 0 }, afterExit: "daemon" },
    });
    await runHeavyCommand(tscBuild, wrapper.host);
    expect(machine.events.filter((event) => event.startsWith("stop"))).toHaveLength(1);
    expect({ units: machine.units.size, stderr: wrapper.stderr }).toEqual({ units: 0, stderr: [] });
  });

  test("an OOM kill names Result=oom-kill, the caps, every OOM killer, and both journals, then resets the unit", async () => {
    const machine = world();
    const wrapper = machine.host({
      pid: 77,
      behavior: {
        exit: { kind: "signal", signal: "SIGKILL" },
        afterExit: { result: "oom-kill", cgroup: "empty" },
      },
    });
    expect(await runHeavyCommand(tscBuild, wrapper.host)).toEqual({ kind: "signal", signal: "SIGKILL" });
    const unit = unitOf(wrapper.spawned[0]);
    expect(wrapper.stderr).toEqual([
      `[heavy] typecheck-tsc: scope ${unit} ended with Result=oom-kill: an OOM killer (its MemoryMax=8.4G with ` +
        "MemorySwapMax=1.0G, lando-heavy.slice's MemoryMax=24.0G shared by every heavy command, the kernel, " +
        "or systemd-oomd) ended it. See journalctl --user -u " +
        `${unit}.scope and journalctl -u systemd-oomd. The host owner can raise one command's cap with ${HEAVY_ENV.memoryMax}.`,
    ]);
    expect(machine.events.at(-1)).toBe(`reset-failed ${unit}.scope`);
    expect(machine.units.size).toBe(0);
  });

  test("a failed scope with processes left keeps its reservation instead of being reset", async () => {
    const machine = world();
    const wrapper = machine.host({
      pid: 77,
      behavior: { exit: { kind: "code", code: 1 }, afterExit: { result: "exit-code", cgroup: "populated" } },
    });
    expect(await runHeavyCommand(tscBuild, wrapper.host)).toEqual({ kind: "code", code: 1 });
    expect(machine.events.some((event) => event.startsWith("reset-failed"))).toBe(false);
    expect(wrapper.stderr).toEqual([
      `[heavy] typecheck-tsc: scope ${unitOf(wrapper.spawned[0])} keeps its reservation because it is failed and its ` +
        "cgroup is not proven empty; admission releases it once systemd lets it go",
    ]);
    expect(machine.units.size).toBe(1);
  });

  test("a failed reset keeps the reservation", async () => {
    const machine = world({ resetFails: true });
    const wrapper = machine.host({
      pid: 77,
      behavior: { exit: { kind: "code", code: 1 }, afterExit: { result: "exit-code", cgroup: "empty" } },
    });
    await runHeavyCommand(tscBuild, wrapper.host);
    expect(wrapper.stderr[0]).toContain("keeps its reservation");
    expect(machine.units.size).toBe(1);
  });

  test("an unreadable scope is stopped anyway, never reset, and reported as unconfirmed", async () => {
    const machine = world({ unitShowFails: true });
    const wrapper = machine.host({
      pid: 77,
      behavior: { exit: { kind: "code", code: 2 }, afterExit: "daemon" },
    });
    expect(await runHeavyCommand(tscBuild, wrapper.host)).toEqual({ kind: "code", code: 2 });
    const unit = unitOf(wrapper.spawned[0]);
    expect(machine.events.filter((event) => !event.startsWith("exit") && !event.startsWith("scope"))).toEqual(
      [`stop ${unit}.scope`],
    );
    expect(wrapper.stderr).toEqual([
      `[heavy] typecheck-tsc: could not confirm scope ${unit} ended (systemctl show exited 1); it keeps its reservation while it is loaded`,
    ]);
  });

  test("a cleanup that throws is reported and never replaces the workload's exit", async () => {
    const machine = world({ unitShowThrows: true });
    const wrapper = machine.host({ pid: 77, behavior: { exit: { kind: "code", code: 5 } } });
    expect(await runHeavyCommand(tscBuild, wrapper.host)).toEqual({ kind: "code", code: 5 });
    expect(wrapper.stderr).toEqual(["[heavy] typecheck-tsc: scope cleanup failed: spawn EACCES"]);
  });
});

describe("signals", () => {
  test("a forwarded signal the command ignores stops its scope once the grace runs out", async () => {
    const machine = world();
    const wrapper = machine.host({ pid: 77, behavior: { ignoresTerm: true } });
    const result = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => wrapper.spawned.length === 1);
    wrapper.signal("SIGTERM");
    machine.elapseHeld();
    expect(await result).toEqual({ kind: "signal", signal: "SIGKILL" });
    const unit = unitOf(wrapper.spawned[0]);
    expect(machine.events).toEqual([
      "scope 77 tsc -b --builders 1",
      "kill 5000 SIGTERM",
      `stop ${unit}.scope`,
      "kill 5000 SIGTERM",
      "kill 5000 SIGKILL",
      "exit 5000",
      `reset-failed ${unit}.scope`,
    ]);
    expect({ units: machine.units.size, stderr: wrapper.stderr }).toEqual({ units: 0, stderr: [] });
  });

  test("a command that outlives a stop that times out is SIGKILLed directly and its scope keeps its reservation", async () => {
    const machine = world({ stopHangs: true });
    const wrapper = machine.host({ pid: 77, behavior: { ignoresTerm: true } });
    const result = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => wrapper.spawned.length === 1);
    wrapper.signal("SIGTERM");
    machine.elapseHeld();
    expect(await result).toEqual({ kind: "signal", signal: "SIGKILL" });
    const unit = unitOf(wrapper.spawned[0]);
    expect(wrapper.stderr).toEqual([
      `[heavy] typecheck-tsc: scope ${unit} keeps its reservation because it is still deactivating; admission releases it once systemd lets it go`,
      `[heavy] typecheck-tsc: pid 5000 outlived the stop of scope ${unit}; sending SIGKILL to pid 5000`,
    ]);
    expect(machine.units.size).toBe(1);
  });

  test("a command that survives SIGKILL is left after a bounded wait", async () => {
    const machine = world({ stopHangs: true });
    const wrapper = machine.host({ pid: 77, behavior: { ignoresTerm: true, stuck: true } });
    const result = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => wrapper.spawned.length === 1);
    wrapper.signal("SIGTERM");
    machine.elapseHeld();
    await settle(() => wrapper.stderr.length === 2);
    machine.elapseHeld();
    expect(await result).toEqual({ kind: "signal", signal: "SIGKILL" });
    expect(wrapper.stderr.at(-1)).toBe(
      "[heavy] typecheck-tsc: pid 5000 did not exit after SIGKILL; leaving it to its scope",
    );
  });

  test("a command that exits within the grace is stopped once, by the exit path", async () => {
    const machine = world();
    const wrapper = machine.host({ pid: 77, behavior: { ignoresTerm: true, afterExit: "daemon" } });
    const result = runHeavyCommand(tscBuild, wrapper.host);
    await settle(() => wrapper.spawned.length === 1);
    wrapper.signal("SIGINT");
    wrapper.signal("SIGINT");
    wrapper.spawned[0]?.exit({ kind: "signal", signal: "SIGINT" });
    await result;
    machine.elapseHeld();
    await new Promise((done) => setImmediate(done));
    expect(machine.events.filter((event) => event.startsWith("stop"))).toHaveLength(1);
  });
});

describe("rerunSelf", () => {
  const self = {
    execPath: "/usr/bin/bun",
    execArgv: ["--smol", "--inspect=0"],
    argv: ["/usr/bin/bun", "/repo/scripts/test-affected.ts", "--run"],
  };

  test("re-runs this process with its runtime flags inside a scope", async () => {
    const machine = world();
    const wrapper = machine.host({ pid: 77, self });
    expect(await rerunSelf("test-affected", wrapper.host)).toEqual({ kind: "code", code: 0 });
    expect(wrapper.spawned[0]?.command).toEqual([
      "/usr/bin/bun",
      "--smol",
      "--inspect=0",
      "/repo/scripts/test-affected.ts",
      "--run",
    ]);
    expect(unitOf(wrapper.spawned[0])).toMatch(/^lando-heavy-test-affected-77-/);
  });

  test.each([
    ["CI", { CI: "1" }],
    ["a held reservation", { [HEAVY_ENV.held]: "lando-heavy-gate-pr-1-a" }],
  ])("under %s it returns nothing and runs nothing, so the caller runs in place", (_name, env) => {
    const machine = world();
    const wrapper = machine.host({ pid: 77, self, env });
    expect(rerunSelf("test-affected", wrapper.host)).toBeUndefined();
    expect(machine.events).toEqual([]);
  });
});
