/**
 * Runs a heavy command in its own transient systemd user scope with a hard memory cap.
 * A leaf scope per command lets systemd-oomd, and the cap itself, kill only that command
 * instead of the long-lived session that started it.
 *
 * MemoryHigh is deliberately unset: its throttling stalls the scope in reclaim, which raises
 * memory pressure on the user manager and can trigger systemd-oomd before MemoryMax does.
 */
import { type Budget, HEAVY_ENV, formatBytes } from "./heavy-command-plan.ts";
import type { Clock } from "./heavy-command-slots.ts";

export type RunCommand = (
  command: readonly string[],
) => Promise<{ readonly code: number; readonly stdout: string }>;

const capProperties = (budget: Budget): readonly string[] => [
  "--property",
  `MemoryMax=${budget.memoryMax}`,
  "--property",
  `MemorySwapMax=${budget.swapMax}`,
  // memory.oom.group: an OOM kill takes the whole scope, not one worker of it.
  "--property",
  "OOMPolicy=kill",
];

export const scopeUnit = (label: string, pid: number, nonce: string): string =>
  `lando-heavy-${label.replace(/[^A-Za-z0-9_-]/g, "-")}-${pid}-${nonce}`;

/** `systemd-run --scope` execs the command in place: same pid, same process group, same fds. */
export const scopeCommand = (input: {
  readonly systemdRun: string;
  readonly unit: string;
  readonly budget: Budget;
  readonly command: readonly string[];
}): readonly string[] => [
  input.systemdRun,
  "--user",
  "--scope",
  "--quiet",
  `--unit=${input.unit}`,
  ...capProperties(input.budget),
  "--",
  ...input.command,
];

/** Proves the user manager accepts a capped scope; a failure means run uncapped. */
export const scopesAvailable = async (
  systemdRun: string,
  budget: Budget,
  run: RunCommand,
): Promise<boolean> =>
  (
    await run([
      systemdRun,
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      ...capProperties(budget),
      "--",
      "true",
    ])
  ).code === 0;

const SETTLING = new Set(["active", "activating", "deactivating", "reloading", "refreshing"]);
const SETTLE_LIMIT_MS = 5_000;
const SETTLE_POLL_MS = 100;

const showValues = (stdout: string): ReadonlyMap<string, string> =>
  new Map(
    stdout.split("\n").flatMap((line) => {
      const separator = line.indexOf("=");
      return separator < 0 ? [] : [[line.slice(0, separator), line.slice(separator + 1)] as const];
    }),
  );

/**
 * Reads why a scope ended once systemd has settled it, then clears a failed scope so no
 * `lando-heavy-*` unit lingers in `systemctl --user list-units --failed`.
 */
export const settleScope = async (input: {
  readonly systemctl: string;
  readonly unit: string;
  readonly run: RunCommand;
  readonly clock: Clock;
}): Promise<"oom-kill" | "ended"> => {
  const name = `${input.unit}.scope`;
  const started = input.clock.now();
  while (true) {
    const { stdout } = await input.run([
      input.systemctl,
      "--user",
      "show",
      name,
      "--property=ActiveState",
      "--property=Result",
    ]);
    const values = showValues(stdout);
    const state = values.get("ActiveState") ?? "inactive";
    if (!SETTLING.has(state) || input.clock.now() - started >= SETTLE_LIMIT_MS) {
      if (state === "failed") await input.run([input.systemctl, "--user", "reset-failed", name]);
      return values.get("Result") === "oom-kill" ? "oom-kill" : "ended";
    }
    await input.clock.sleep(SETTLE_POLL_MS);
  }
};

export const oomMessage = (label: string, budget: Budget): string =>
  `[heavy] ${label} ran out of memory: systemd killed its scope at MemoryMax=${formatBytes(budget.memoryMax)} ` +
  `(+${formatBytes(budget.swapMax)} swap). Raise the cap with ${HEAVY_ENV.memoryMax}=<size>, e.g. ` +
  `${HEAVY_ENV.memoryMax}=${formatBytes(budget.memoryMax * 1.5)}.`;

export const uncappedNote = (label: string): string =>
  `[heavy] ${label}: systemd user scopes are unavailable, so it runs without a memory cap`;
