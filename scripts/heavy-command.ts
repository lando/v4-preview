#!/usr/bin/env bun
/**
 * Host-wide limiter for heavy repository commands: `bun run scripts/heavy-command.ts <label> -- <command...>`.
 * See `HELP`.
 */
import { lstatSync, readFileSync } from "node:fs";
import { constants, userInfo } from "node:os";
import { HEAVY_ENV, HeavyConfigError, budget, formatBytes } from "./heavy-command-plan.ts";
import { PoolError, flockPool, poolDirectory, preparePoolDirectory } from "./heavy-command-pool.ts";
import { type Exit, type HeavyHost, type Workload, rerunSelf, runHeavyCommand } from "./heavy-command-run.ts";

const HELP = `Usage: bun run scripts/heavy-command.ts <label> -- <command> [args...]

Runs a heavy command (full typecheck, unit shards, test:affected --run, knip, gate:pr)
holding one slot of the user's host-wide pool, shared by every worktree and shell, inside
its own systemd user scope with a hard memory cap. While every slot is busy it prints who
holds them, at least once a minute. When the command ends, or a forwarded Ctrl-C or SIGTERM
outlasts a short grace, its whole scope is stopped before the slot is released.

It passes the command straight through when CI is set, off Linux, without flock(1), and
inside another heavy command (${HEAVY_ENV.held} is set). Without systemd user scopes it
still takes a slot but runs uncapped.

Host-owner tuning (not a way past a wait: the first holder of an idle pool records the
pool's budget, and everyone admitted while any slot is held uses it):
  ${HEAVY_ENV.slots}       slots (default: how many of the heaviest command fit beside a
                          reserve of max(4G, MemTotal/4), at most MemTotal/2)
  ${HEAVY_ENV.memoryMax}  MemoryMax per command, e.g. 20G (default: that memory / slots)
  ${HEAVY_ENV.swapMax}    MemorySwapMax per command (default: 1G)
`;

const FORWARDED: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

const spawnWorkload: HeavyHost["spawn"] = (command, env): Workload => {
  const child = Bun.spawn([...command], { env: { ...env }, stdio: ["inherit", "inherit", "inherit"] });
  return {
    pid: child.pid,
    kill: (signal) => child.kill(signal),
    exited: child.exited.then(
      (): Exit =>
        child.signalCode === null
          ? { kind: "code", code: child.exitCode ?? 1 }
          : { kind: "signal", signal: child.signalCode },
    ),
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

const readIfPresent = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
};

const ownerOf = (path: string): number | undefined => {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() ? stat.uid : undefined;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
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
  self: { execPath: process.execPath, execArgv: process.execArgv, argv: process.argv },
  which: (name) => Bun.which(name, { PATH: process.env.PATH ?? "", cwd: process.cwd() }),
  memTotal,
  pool: (flock) => {
    const { uid } = userInfo();
    const dir = poolDirectory(uid, ownerOf);
    preparePoolDirectory(dir, uid);
    return flockPool({
      dir,
      flock,
      isAlive,
      inScope: (pid, unit) => readIfPresent(`/proc/${pid}/cgroup`).trimEnd().endsWith(`/${unit}.scope`),
    });
  },
  run: async (command, timeoutMs) => {
    const child = Bun.spawn([...command], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { code: child.exitCode ?? -1, stdout };
  },
  spawn: spawnWorkload,
  onSignal: (listener) => {
    for (const signal of FORWARDED) process.on(signal, listener);
    return () => {
      for (const signal of FORWARDED) process.off(signal, listener);
    };
  },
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

const reportFailures = async (label: string, run: () => Promise<Exit> | undefined): Promise<void> => {
  try {
    const pending = run();
    if (pending !== undefined) exitLike(await pending);
  } catch (error) {
    if (!(error instanceof HeavyConfigError || error instanceof PoolError)) throw error;
    process.stderr.write(`[heavy] ${label}: ${error.message}\n`);
    process.exit(2);
  }
};

/**
 * For an entrypoint that limits only some of its modes: re-runs this process (runtime flags
 * included) under a slot and never returns, or returns when the limiter would pass through so
 * the caller runs in place.
 */
export const rerunHoldingSlot = (label: string): Promise<void> =>
  reportFailures(label, () => rerunSelf(label, realHost()));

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
        `\nAn idle pool on this host gets: ${slots} slot(s), MemoryMax=${formatBytes(memoryMax)}, MemorySwapMax=${formatBytes(swapMax)}\n`,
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
  await reportFailures(label, () => runHeavyCommand({ label, command }, realHost()));
};

if (import.meta.main) await main(process.argv.slice(2));
