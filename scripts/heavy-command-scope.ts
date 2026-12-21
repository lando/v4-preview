/**
 * Runs a heavy command in its own transient systemd user scope with a hard memory cap, and
 * stops that scope when the command is done. A leaf scope per command lets systemd-oomd, and
 * the cap itself, kill only that command instead of the long-lived session that started it.
 *
 * MemoryHigh is deliberately unset: its throttling stalls the scope in reclaim, which raises
 * memory pressure on the user manager and can trigger systemd-oomd before MemoryMax does.
 * Every systemctl call is bounded; diagnosis is best effort and never replaces the exit.
 */
import { type Budget, HEAVY_ENV, formatBytes } from "./heavy-command-plan.ts";
import type { Clock } from "./heavy-command-slots.ts";

export type RunCommand = (
  command: readonly string[],
  timeoutMs: number,
) => Promise<{ readonly code: number; readonly stdout: string }>;

export interface ScopeTools {
  readonly systemdRun: string;
  readonly systemctl: string;
  /** `--expand-environment=no` where systemd-run knows it (v254+); older ones never expand. */
  readonly literal: readonly string[];
}

const LITERAL = "--expand-environment=no";
const QUERY_TIMEOUT_MS = 5_000;
/** The scope escalates to SIGKILL after TimeoutStopSec, so a stop finishes well inside this. */
const STOP_TIMEOUT_MS = 15_000;

const capProperties = (budget: Budget): readonly string[] => [
  "--property",
  `MemoryMax=${budget.memoryMax}`,
  "--property",
  `MemorySwapMax=${budget.swapMax}`,
  // memory.oom.group: an OOM kill takes the whole scope, not one worker of it.
  "--property",
  "OOMPolicy=kill",
  "--property",
  "TimeoutStopSec=5s",
];

export const scopeUnit = (label: string, pid: number, nonce: string): string =>
  `lando-heavy-${label.replace(/[^A-Za-z0-9_-]/g, "-")}-${pid}-${nonce}`;

/** `systemd-run --scope` execs the command in place: same pid, same process group. */
export const scopeCommand = (input: {
  readonly tools: ScopeTools;
  readonly unit: string;
  readonly budget: Budget;
  readonly command: readonly string[];
}): readonly string[] => [
  input.tools.systemdRun,
  "--user",
  "--scope",
  "--quiet",
  ...input.tools.literal,
  `--unit=${input.unit}`,
  ...capProperties(input.budget),
  "--",
  ...input.command,
];

/** Proves the user manager accepts a capped scope; undefined means run uncapped. */
export const probeScopes = async (
  tools: Omit<ScopeTools, "literal">,
  budget: Budget,
  run: RunCommand,
): Promise<ScopeTools | undefined> => {
  for (const literal of [[LITERAL], []]) {
    const probe = [tools.systemdRun, "--user", "--scope", "--quiet", "--collect", ...literal];
    if ((await run([...probe, ...capProperties(budget), "--", "true"], QUERY_TIMEOUT_MS)).code === 0)
      return { ...tools, literal };
  }
  return undefined;
};

const SETTLING = new Set(["active", "activating", "deactivating", "reloading", "refreshing"]);
const POLL_MS = 100;
const SETTLE_LIMIT_MS = 30_000;

type ScopeState =
  | { readonly kind: "known"; readonly active: string; readonly result: string }
  | { readonly kind: "unknown"; readonly detail: string };

const showScope = async (tools: ScopeTools, name: string, run: RunCommand): Promise<ScopeState> => {
  const query = [tools.systemctl, "--user", "show", name, "--property=ActiveState", "--property=Result"];
  const { code, stdout } = await run(query, QUERY_TIMEOUT_MS);
  const values = new Map(
    stdout.split("\n").flatMap((line) => {
      const separator = line.indexOf("=");
      return separator < 0 ? [] : [[line.slice(0, separator), line.slice(separator + 1)] as const];
    }),
  );
  const active = values.get("ActiveState");
  const result = values.get("Result");
  return code === 0 && active !== undefined && result !== undefined
    ? { kind: "known", active, result }
    : { kind: "unknown", detail: `systemctl show exited ${code}` };
};

export type ScopeEnding =
  /** `stopped` says whether this call had to stop it; `cleared` whether a failed unit was reset. */
  | { readonly kind: "ended"; readonly result: string; readonly stopped: boolean; readonly cleared: boolean }
  | { readonly kind: "running" }
  | { readonly kind: "unknown"; readonly detail: string };

/**
 * Ends a scope and reports how it ended. It first waits up to `selfSettleMs` for the scope to
 * end on its own (an OOM kill takes the whole scope down and records Result=oom-kill), then
 * stops whatever is left, such as a daemon the command started, and resets a failed unit so no
 * `lando-heavy-*` unit lingers in `systemctl --user list-units --failed`.
 */
export const endScope = async (input: {
  readonly tools: ScopeTools;
  readonly unit: string;
  readonly run: RunCommand;
  readonly clock: Clock;
  readonly selfSettleMs: number;
}): Promise<ScopeEnding> => {
  const name = `${input.unit}.scope`;
  const settled = async (limitMs: number): Promise<ScopeState> => {
    const started = input.clock.now();
    let state = await showScope(input.tools, name, input.run);
    while (state.kind === "known" && SETTLING.has(state.active) && input.clock.now() - started < limitMs) {
      await input.clock.sleep(POLL_MS);
      state = await showScope(input.tools, name, input.run);
    }
    return state;
  };
  let state = await settled(input.selfSettleMs);
  const stopped = state.kind === "unknown" || SETTLING.has(state.active);
  if (stopped) {
    await input.run([input.tools.systemctl, "--user", "stop", name], STOP_TIMEOUT_MS);
    state = await settled(SETTLE_LIMIT_MS);
  }
  if (state.kind === "unknown") return state;
  if (SETTLING.has(state.active)) return { kind: "running" };
  const cleared =
    state.active !== "failed" ||
    (await input.run([input.tools.systemctl, "--user", "reset-failed", name], QUERY_TIMEOUT_MS)).code === 0;
  return { kind: "ended", result: state.result, stopped, cleared };
};

export const oomMessage = (input: {
  readonly label: string;
  readonly unit: string;
  readonly budget: Budget;
}) =>
  `[heavy] ${input.label}: systemd ended scope ${input.unit} with Result=oom-kill: it hit ` +
  `MemoryMax=${formatBytes(input.budget.memoryMax)} (+${formatBytes(input.budget.swapMax)} swap), or ` +
  `systemd-oomd killed it for host memory pressure. See journalctl --user -u ${input.unit}.scope and ` +
  `journalctl -u systemd-oomd. The host owner can raise the cap with ${HEAVY_ENV.memoryMax}.`;

export const uncappedNote = (label: string): string =>
  `[heavy] ${label}: systemd user scopes are unavailable, so it runs without a memory cap`;
