#!/usr/bin/env bun
/**
 * Host-wide limiter for heavy repository commands: `bun run scripts/heavy-command.ts <label> -- <command...>`.
 * See `HELP`.
 */
import { readFileSync } from "node:fs";
import { constants, userInfo } from "node:os";
import { HEAVY_ENV, HeavyConfigError, budget, engagement, formatBytes } from "./heavy-command-plan.ts";
import { type Exit, type HeavyHost, type Workload, runHeavyCommand } from "./heavy-command-run.ts";
import { SlotLockError, flockSlotLocks, prepareSlotDirectory, slotDirectory } from "./heavy-command-slots.ts";

const HELP = `Usage: bun run scripts/heavy-command.ts <label> -- <command> [args...]

Runs a heavy command (full typecheck, unit shards, test:affected --run, knip, gate:pr)
holding one of a few host-wide slots shared by every worktree, inside its own systemd user
scope with a hard memory cap. While every slot is busy it prints who holds them, at least
once a minute. If the cap is hit, systemd kills only that command and this names the cap.

It passes the command straight through when CI is set, off Linux, without flock(1), and
inside another heavy command (${HEAVY_ENV.held} is set). Without systemd user scopes it
still takes a slot but runs uncapped.

Environment:
  ${HEAVY_ENV.slots}       slots on this host (default: how many of the heaviest command
                          fit beside a reserve of max(4G, MemTotal/4), at most MemTotal/2)
  ${HEAVY_ENV.memoryMax}  MemoryMax per command, e.g. 20G (default: that memory / slots)
  ${HEAVY_ENV.swapMax}    MemorySwapMax per command (default: 1G)
`;

const FORWARDED: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

const spawnWorkload: HeavyHost["spawn"] = (command, options): Workload => {
  const child = Bun.spawn([...command], {
    env: { ...options.env },
    stdio:
      options.lockFd === undefined
        ? ["inherit", "inherit", "inherit"]
        : ["inherit", "inherit", "inherit", options.lockFd],
  });
  const forward = (signal: NodeJS.Signals): void => {
    child.kill(signal);
  };
  for (const signal of FORWARDED) process.on(signal, forward);
  return {
    pid: child.pid,
    exited: child.exited.then((): Exit => {
      for (const signal of FORWARDED) process.off(signal, forward);
      return child.signalCode === null
        ? { kind: "code", code: child.exitCode ?? 1 }
        : { kind: "signal", signal: child.signalCode };
    }),
  };
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
};

const memTotal = (): number => {
  const match = /^MemTotal:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
  if (match?.[1] === undefined) throw new HeavyConfigError("/proc/meminfo has no MemTotal line");
  return Number(match[1]) * 1024;
};

const realHost = (): HeavyHost => ({
  platform: process.platform,
  env: process.env,
  cwd: process.cwd(),
  pid: process.pid,
  which: (name) => Bun.which(name),
  memTotal,
  locks: (flock) => {
    const { uid } = userInfo();
    const dir = slotDirectory(process.env, uid);
    prepareSlotDirectory(dir, uid);
    return flockSlotLocks({ dir, flock, isAlive });
  },
  run: async (command) => {
    const child = Bun.spawn([...command], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { code, stdout };
  },
  spawn: spawnWorkload,
  clock: { now: Date.now, sleep: (ms) => Bun.sleep(ms) },
  stderr: (line) => {
    process.stderr.write(`${line}\n`);
  },
});

/** Ends this process the way the workload ended: the same signal, or the same exit code. */
const exitLike = (exit: Exit): never => {
  if (exit.kind === "code") process.exit(exit.code);
  process.kill(process.pid, exit.signal);
  process.exit(128 + (typeof exit.signal === "number" ? exit.signal : constants.signals[exit.signal]));
};

const runOrReport = async (label: string, command: readonly string[]): Promise<never> => {
  try {
    return exitLike(await runHeavyCommand({ label, command }, realHost()));
  } catch (error) {
    if (!(error instanceof HeavyConfigError || error instanceof SlotLockError)) throw error;
    process.stderr.write(`[heavy] ${label}: ${error.message}\n`);
    return process.exit(2);
  }
};

/**
 * For an entrypoint that limits only some of its modes: re-runs this process under a slot and
 * never returns, or returns when the limiter would pass through so the caller runs in place.
 */
export const rerunHoldingSlot = async (label: string): Promise<void> => {
  const mode = engagement({ platform: process.platform, env: process.env, flock: Bun.which("flock") });
  if (mode.kind === "limited") await runOrReport(label, [process.execPath, ...process.argv.slice(1)]);
};

const main = async (args: readonly string[]): Promise<void> => {
  const separator = args.indexOf("--");
  const head = separator < 0 ? args : args.slice(0, separator);
  const command = separator < 0 ? [] : args.slice(separator + 1);
  if (head.includes("--help")) {
    process.stdout.write(HELP);
    if (process.platform !== "linux") return;
    try {
      const { slots, memoryMax, swapMax } = budget(memTotal(), process.env);
      process.stdout.write(
        `\nThis host: ${slots} slot(s), MemoryMax=${formatBytes(memoryMax)}, MemorySwapMax=${formatBytes(swapMax)}\n`,
      );
    } catch (error) {
      if (!(error instanceof HeavyConfigError)) throw error;
      process.stdout.write(`\nThis host: ${error.message}\n`);
    }
    return;
  }
  const [label, ...extra] = head;
  if (label === undefined || extra.length > 0 || command.length === 0) {
    process.stderr.write(HELP);
    process.exit(2);
  }
  await runOrReport(label, command);
};

if (import.meta.main) await main(process.argv.slice(2));
