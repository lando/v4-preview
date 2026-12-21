#!/usr/bin/env bun
/**
 * Host-wide limiter for heavy repository commands: `bun run scripts/heavy-command.ts <label> -- <command...>`.
 * See `HELP`.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { constants, userInfo } from "node:os";
import { PoolError, flockPool, poolDirectory, preparePoolDirectory } from "./heavy-command-lock.ts";
import {
  HEAVY_ENV,
  HeavyConfigError,
  MEASURED_LABELS,
  formatBytes,
  reservation,
  sharedBytes,
} from "./heavy-command-plan.ts";
import { type Exit, type HeavyHost, type Workload, rerunSelf, runHeavyCommand } from "./heavy-command-run.ts";
import { type CgroupState, parseCgroupEvents } from "./heavy-command-scope.ts";

const HELP = `Usage: bun run scripts/heavy-command.ts <label> -- <command> [args...]

Runs a heavy command (full typecheck, unit shards, test:affected --run, knip, gate:pr) inside
its own systemd user scope with a hard memory cap. The scope is the command's reservation
against a memory budget shared by every worktree and shell of this user: a command starts
only when the reservations of all loaded lando-heavy scopes plus its own fit, and its
reservation lasts exactly while its scope is loaded. While it waits it prints who holds the
budget, at least once a minute. When the command ends, or a forwarded Ctrl-C or SIGTERM
outlasts a short grace, its scope is stopped; a scope whose wrapper is gone is stopped by
the next command that waits.

It passes the command straight through when CI is set, off Linux, and inside another heavy
command (${HEAVY_ENV.held} is set). Without flock(1) or systemd's tools it runs uncapped,
holding nothing, and says so.

Each label reserves its measured peak and is capped above it. A label that has not been
measured (test-unit and test-affected so far) reserves the whole budget, so it runs alone.

Host-owner tuning (never a way past a wait):
  ${HEAVY_ENV.memoryMax}  this command's MemoryMax, e.g. 20G; its reservation rises
                          to match, up to the whole budget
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

const errorCode = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;

/** Reads a file that may be missing; a process that just exited reads as missing too. */
const readIfPresent = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ESRCH") return undefined;
    throw error;
  }
};

/** Field 22 of /proc/<pid>/stat, counted after the parenthesized command name. */
const processStart = (pid: number | "self"): string | undefined => {
  const stat = readIfPresent(`/proc/${pid}/stat`);
  return stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
};

const cgroup = (controlGroup: string): CgroupState => {
  // Only the unified (v2) hierarchy says whether a cgroup is populated.
  if (!existsSync("/sys/fs/cgroup/cgroup.controllers")) return "unknown";
  const directory = `/sys/fs/cgroup${controlGroup}`;
  if (!existsSync(directory)) return "empty";
  return parseCgroupEvents(readIfPresent(`${directory}/cgroup.events`) ?? "");
};

const ownerOf = (path: string): number | undefined => {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() ? stat.uid : undefined;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
};

const memTotal = (): number => {
  const match = /^MemTotal:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
  if (match?.[1] === undefined) throw new HeavyConfigError("/proc/meminfo has no MemTotal line");
  return Number(match[1]) * 1024;
};

/** The real host; tests that need real systemd but a narrower effect replace members of it. */
export const realHost = (): HeavyHost => ({
  platform: process.platform,
  env: process.env,
  cwd: process.cwd(),
  pid: process.pid,
  pidStart: (process.platform === "linux" ? processStart("self") : undefined) ?? "",
  self: { execPath: process.execPath, execArgv: process.execArgv, argv: process.argv },
  which: (name) => Bun.which(name, { PATH: process.env.PATH ?? "", cwd: process.cwd() }),
  memTotal,
  pool: (flock) => {
    const { uid } = userInfo();
    const dir = poolDirectory(uid, ownerOf);
    preparePoolDirectory(dir, uid);
    return flockPool({ dir, flock });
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
  processStart,
  cgroup,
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
 * included) in a scope and never returns, or returns when the limiter would pass through so
 * the caller runs in place.
 */
export const rerunInScope = (label: string): Promise<void> =>
  reportFailures(label, () => rerunSelf(label, realHost()));

const hostBudget = (): string => {
  const total = memTotal();
  const shared = sharedBytes(total);
  const row = (label: string, name = label) => {
    const caps = reservation(label, total, process.env);
    return `  ${name.padEnd(16)} reserves ${formatBytes(caps.reserve).padStart(6)}, capped at ${formatBytes(caps.memoryMax)}`;
  };
  return [
    `\nOn this host the shared budget is ${formatBytes(shared)} of ${formatBytes(total)}:`,
    ...MEASURED_LABELS.map((label) => row(label)),
    row("", "any other label"),
    "",
  ].join("\n");
};

const main = async (args: readonly string[]): Promise<void> => {
  const separator = args.indexOf("--");
  const head = separator < 0 ? args : args.slice(0, separator);
  const command = separator < 0 ? [] : args.slice(separator + 1);
  if (head.includes("--help")) {
    process.stdout.write(HELP);
    if (process.platform !== "linux") return;
    try {
      process.stdout.write(hostBudget());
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
