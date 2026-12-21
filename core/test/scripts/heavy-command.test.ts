import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { HEAVY_ENV } from "../../../scripts/heavy-command-plan.ts";
import { type Exit, type HeavyHost, runHeavyCommand } from "../../../scripts/heavy-command-run.ts";
import type { Holder } from "../../../scripts/heavy-command-slots.ts";

const GIB = 1024 ** 3;
const repoRoot = resolve(import.meta.dirname, "../../..");

/** Time passes only when the code under test sleeps. */
const fakeClock = () => {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
};

interface Recorded {
  readonly spawned: {
    readonly command: readonly string[];
    readonly env: HeavyHost["env"];
    readonly lockFd?: number | undefined;
  }[];
  readonly ran: (readonly string[])[];
  readonly stderr: string[];
  readonly published: Holder[];
  locksRequested: number;
  released: number;
}

const hostWith = (input: {
  readonly env?: HeavyHost["env"];
  readonly scopes?: boolean;
  readonly exit?: Exit;
  readonly show?: string;
}): { readonly host: HeavyHost; readonly recorded: Recorded } => {
  const recorded: Recorded = {
    spawned: [],
    ran: [],
    stderr: [],
    published: [],
    locksRequested: 0,
    released: 0,
  };
  const host: HeavyHost = {
    platform: "linux",
    env: input.env ?? { PATH: "/usr/bin" },
    cwd: "/work/core4-feature",
    pid: 77,
    which: (name) => `/usr/bin/${name}`,
    memTotal: () => 32 * GIB,
    locks: () => {
      recorded.locksRequested++;
      return {
        tryAcquire: async (slot) => ({
          kind: "acquired",
          held: {
            slot,
            fd: 9,
            publish: (entry) => void recorded.published.push(entry),
            release: () => void recorded.released++,
          },
        }),
      };
    },
    run: async (command) => {
      recorded.ran.push(command);
      if (command.includes("show"))
        return { code: 0, stdout: input.show ?? "ActiveState=inactive\nResult=success\n" };
      return { code: command.includes("true") && input.scopes === false ? 1 : 0, stdout: "" };
    },
    spawn: (command, options) => {
      recorded.spawned.push({ command, env: options.env, lockFd: options.lockFd });
      return { pid: 5150, exited: Promise.resolve(input.exit ?? { kind: "code", code: 0 }) };
    },
    clock: fakeClock(),
    stderr: (line) => void recorded.stderr.push(line),
  };
  return { host, recorded };
};

const typecheck = { label: "typecheck", command: ["tsc", "-b"] } as const;

describe("runHeavyCommand", () => {
  test.each([
    ["CI", { CI: "1" }],
    ["a nested heavy command", { [HEAVY_ENV.held]: "0" }],
  ])("under %s runs the bare command with an untouched environment and takes no slot", async (_name, env) => {
    const { host, recorded } = hostWith({ env, exit: { kind: "code", code: 3 } });
    expect(await runHeavyCommand(typecheck, host)).toEqual({ kind: "code", code: 3 });
    expect(recorded.spawned).toEqual([{ command: ["tsc", "-b"], env, lockFd: undefined }]);
    expect(recorded.locksRequested).toBe(0);
    expect(recorded.stderr).toEqual([]);
  });

  test("hands the slot's descriptor and the nested marker to a capped scope, then frees the slot", async () => {
    const { host, recorded } = hostWith({});
    expect(await runHeavyCommand(typecheck, host)).toEqual({ kind: "code", code: 0 });
    const [workload] = recorded.spawned;
    expect(workload?.lockFd).toBe(9);
    expect(workload?.env[HEAVY_ENV.held]).toBe("0");
    expect(workload?.command.slice(0, 3)).toEqual(["/usr/bin/systemd-run", "--user", "--scope"]);
    expect(workload?.command).toContain(`MemoryMax=${24 * GIB}`);
    expect(workload?.command.slice(-3)).toEqual(["--", "tsc", "-b"]);
    expect(recorded.published).toMatchObject([{ pid: 5150, worktree: "core4-feature", command: "tsc -b" }]);
    expect(recorded.released).toBe(1);
  });

  test("without systemd user scopes it notes the missing cap once and still runs holding a slot", async () => {
    const { host, recorded } = hostWith({ scopes: false });
    await runHeavyCommand(typecheck, host);
    expect(recorded.stderr).toHaveLength(1);
    expect(recorded.spawned.map(({ command, lockFd }) => ({ command, lockFd }))).toEqual([
      { command: ["tsc", "-b"], lockFd: 9 },
    ]);
    expect(recorded.released).toBe(1);
  });

  test("an OOM-killed scope names the cap and its variable, and clears the failed unit", async () => {
    const { host, recorded } = hostWith({
      exit: { kind: "signal", signal: "SIGKILL" },
      show: "Result=oom-kill\nActiveState=failed\n",
    });
    expect(await runHeavyCommand(typecheck, host)).toEqual({ kind: "signal", signal: "SIGKILL" });
    expect(recorded.stderr).toHaveLength(1);
    expect(recorded.stderr[0]).toContain(HEAVY_ENV.memoryMax);
    expect(recorded.stderr[0]).toContain("MemoryMax=24.0G");
    expect(recorded.ran.filter((command) => command.includes("reset-failed"))).toHaveLength(1);
    expect(recorded.released).toBe(1);
  });

  test("an ordinary failure prints nothing extra and leaves no unit to clear", async () => {
    const { host, recorded } = hostWith({ exit: { kind: "code", code: 2 } });
    expect(await runHeavyCommand(typecheck, host)).toEqual({ kind: "code", code: 2 });
    expect(recorded.stderr).toEqual([]);
    expect(recorded.ran.filter((command) => command.includes("reset-failed"))).toEqual([]);
  });
});

describe("heavy-command CLI in CI", () => {
  const env = (): Record<string, string | undefined> => {
    const { [HEAVY_ENV.held]: _held, ...rest } = process.env;
    return { ...rest, CI: "1" };
  };
  const capture = async (command: readonly string[]) => {
    const child = Bun.spawn([...command], { cwd: repoRoot, env: env(), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    await child.exited;
    return { stdout, stderr, exitCode: child.exitCode, signalCode: child.signalCode };
  };
  const script = (body: string): readonly string[] => [process.execPath, "-e", body];
  const wrapped = (command: readonly string[]) => [
    process.execPath,
    "scripts/heavy-command.ts",
    "probe",
    "--",
    ...command,
  ];

  test.each([
    ["a passing", script('process.stdout.write("out\\n"); process.stderr.write("err\\n")')],
    ["a failing", script('process.stdout.write("out\\n"); process.stderr.write("err\\n"); process.exit(3)')],
    ["a signalled", script('process.stdout.write("out\\n"); process.kill(process.pid, "SIGTERM")')],
  ])("passes %s command's output and ending through unchanged", async (_name, command) => {
    expect(await capture(wrapped(command))).toEqual(await capture(command));
  });
});
