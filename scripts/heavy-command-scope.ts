/**
 * systemd effects of the heavy-command limiter: starting a command in its own transient user
 * scope with a hard memory cap, reading the ledger of those scopes, and ending one. A leaf
 * scope per command lets the cap, the kernel, or systemd-oomd kill only that command instead of
 * the long-lived session that started it.
 *
 * Every scope runs in one slice whose MemoryMax is the shared budget, so heavy commands that
 * outgrow their reservations together are capped together: the kernel then kills one of them
 * inside the slice, never anything outside it.
 *
 * MemoryHigh is deliberately unset: its throttling stalls the scope in reclaim, which raises
 * memory pressure on the user manager and can trigger systemd-oomd before MemoryMax does.
 * Scopes are not --collect: an OOM-killed scope stays loaded as failed, keeping its Result and
 * its reservation until it is proven empty and reset. Every systemctl call is bounded.
 */

import {
  type LedgerUnit,
  type Owner,
  RUNNING_STATES,
  SHOW_PROPERTIES,
  UNIT_PATTERN,
  parseUnits,
} from "./heavy-command-ledger.ts";
import { HEAVY_ENV, type Reservation, formatBytes } from "./heavy-command-plan.ts";

export type RunCommand = (
  command: readonly string[],
  timeoutMs: number,
) => Promise<{ readonly code: number; readonly stdout: string }>;

export interface Clock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export type CgroupState = "populated" | "empty" | "unknown";

export const parseCgroupEvents = (text: string): CgroupState =>
  /^populated 0$/m.test(text) ? "empty" : /^populated 1$/m.test(text) ? "populated" : "unknown";

export interface Systemd {
  readonly systemdRun: string;
  readonly systemctl: string;
  /** `--expand-environment=no` where systemd-run knows it (v254+); older ones never expand a scope's argv. */
  readonly literal: readonly string[];
  readonly run: RunCommand;
  /** What a cgroup v2 directory, given as systemd's ControlGroup path, holds. */
  readonly cgroup: (controlGroup: string) => CgroupState;
}

/**
 * Bounds every command by its own timeout. The runner's kill timer alone is not enough: a child
 * stuck in the kernel after SIGKILL, or a descendant holding its stdout open, would keep the
 * caller (and the pool mutex it may hold) waiting, so at the deadline the command reads as
 * failed (code -1) whatever it is still doing.
 */
export const boundedRun =
  (run: RunCommand, clock: Clock): RunCommand =>
  (command, timeoutMs) =>
    Promise.race([run(command, timeoutMs), clock.sleep(timeoutMs).then(() => ({ code: -1, stdout: "" }))]);

export const QUERY_TIMEOUT_MS = 5_000;
/** The parent of every heavy-command scope; its MemoryMax caps all of them together. */
export const SLICE = "lando-heavy.slice";
/** The scope escalates to SIGKILL after TimeoutStopSec, so a stop finishes well inside this. */
const STOP_TIMEOUT_MS = 15_000;
const POLL_MS = 100;
const SETTLE_AFTER_STOP_MS = 10_000;
const LITERAL = "--expand-environment=no";
const LITERAL_SINCE = 254;

export const literalArgs = async (systemdRun: string, run: RunCommand): Promise<readonly string[]> => {
  const { code, stdout } = await run([systemdRun, "--version"], QUERY_TIMEOUT_MS);
  const version = code === 0 ? Number(/^systemd (\d+)/.exec(stdout)?.[1] ?? 0) : 0;
  return version >= LITERAL_SINCE ? [LITERAL] : [];
};

/** Whether `systemctl --user` reaches a user manager at all. */
export const managerReachable = async (systemd: Systemd): Promise<boolean> =>
  (await systemd.run([systemd.systemctl, "--user", "show", "--property=Version"], QUERY_TIMEOUT_MS)).code ===
  0;

/**
 * Sets the slice's aggregate memory cap. Runtime only: it lasts until reboot, and every launch
 * sets it again, so it always matches the budget this host computes. Swap stays uncapped at the
 * slice: each scope's own MemorySwapMax bounds it, and a slice cap lower than a running scope's
 * could squeeze that scope below its own.
 */
export const capSlice = async (systemd: Systemd, memoryMax: number): Promise<string | undefined> => {
  const { code } = await systemd.run(
    [
      systemd.systemctl,
      "--user",
      "set-property",
      "--runtime",
      SLICE,
      `MemoryMax=${memoryMax}`,
      "MemorySwapMax=infinity",
    ],
    QUERY_TIMEOUT_MS,
  );
  return code === 0 ? undefined : `systemctl set-property ${SLICE} exited ${code}`;
};

/** Exit status of a gate that refused, and of a wrapper whose scope could not start. */
export const LAUNCH_FAILED = 125;

/**
 * Runs inside the scope, so only after systemd registered it. It refuses unless the owning
 * wrapper is still alive (not a zombie, same start time): a wrapper that died before
 * registration may already have been replaced by another admission, which must not be joined
 * by a late command. Otherwise it creates the ready file and becomes the command (same pid).
 * Fields after the last ") " of /proc/<pid>/stat start at field 3 (state); field 22 is ${20}.
 */
const GATE = [
  'alive() { case $1 in Z|X|x) return 1;; esac; [ "${20}" = "$start" ]; }',
  "ready=$1 pid=$2 start=$3; shift 3",
  '{ read -r stat <"/proc/$pid/stat"; } 2>/dev/null && alive ${stat##*) } || {',
  `  echo "[heavy] the wrapper of this scope (pid $pid) is gone; not running $1" >&2; exit ${LAUNCH_FAILED}; }`,
  ': >"$ready"; exec "$@"',
].join("\n");

/** `systemd-run --scope` execs its command in place: same pid, same process group. */
export const scopeCommand = (input: {
  readonly systemd: Systemd;
  readonly unit: string;
  readonly owner: Owner;
  readonly description: string;
  readonly caps: Reservation;
  readonly ready: string;
  readonly command: readonly string[];
}): readonly string[] => [
  input.systemd.systemdRun,
  "--user",
  "--scope",
  "--quiet",
  ...input.systemd.literal,
  `--unit=${input.unit}`,
  `--slice=${SLICE}`,
  `--description=${input.description}`,
  "--property",
  `MemoryMax=${input.caps.memoryMax}`,
  "--property",
  `MemorySwapMax=${input.caps.swapMax}`,
  // memory.oom.group: an OOM kill takes the whole scope, not one worker of it.
  "--property",
  "OOMPolicy=kill",
  "--property",
  "TimeoutStopSec=5s",
  "--",
  "sh",
  "-c",
  GATE,
  "sh",
  input.ready,
  `${input.owner.pid}`,
  input.owner.start,
  ...input.command,
];

/** --all: a wildcard otherwise leaves out loaded units that are inactive. */
const SHOW_ARGS = ["--all", ...SHOW_PROPERTIES.map((property) => `--property=${property}`)];

type Ledger =
  | { readonly kind: "known"; readonly units: readonly LedgerUnit[] }
  | { readonly kind: "unknown"; readonly detail: string };

/** Every loaded lando-heavy scope: the whole ledger. */
export const readLedger = async (systemd: Systemd): Promise<Ledger> => {
  const { code, stdout } = await systemd.run(
    [systemd.systemctl, "--user", "show", UNIT_PATTERN, ...SHOW_ARGS],
    QUERY_TIMEOUT_MS,
  );
  if (code !== 0) return { kind: "unknown", detail: `systemctl show exited ${code}` };
  const units = parseUnits(stdout).filter(
    (unit) => unit.loaded && unit.id.startsWith("lando-heavy-") && unit.id.endsWith(".scope"),
  );
  return { kind: "known", units };
};

type UnitState =
  | { readonly kind: "known"; readonly unit: LedgerUnit }
  | { readonly kind: "unknown"; readonly detail: string };

const readUnit = async (systemd: Systemd, name: string): Promise<UnitState> => {
  const { code, stdout } = await systemd.run(
    [systemd.systemctl, "--user", "show", name, ...SHOW_ARGS],
    QUERY_TIMEOUT_MS,
  );
  const [unit] = parseUnits(stdout);
  return code === 0 && unit !== undefined && unit.active !== ""
    ? { kind: "known", unit }
    : { kind: "unknown", detail: `systemctl show exited ${code}` };
};

/** Whether a settled unit's cgroup is proven empty: cgroup.events says populated 0, or it is gone. */
const provenEmpty = async (systemd: Systemd, unit: LedgerUnit): Promise<boolean> => {
  let path = unit.controlGroup;
  if (path === "") {
    // systemd forgets a cgroup it failed to remove, so the path comes from the unit's slice.
    if (unit.slice === "") return false;
    const query = [systemd.systemctl, "--user", "show", unit.slice, "--property=ControlGroup", "--value"];
    const { code, stdout } = await systemd.run(query, QUERY_TIMEOUT_MS);
    const slice = stdout.trim();
    if (code !== 0 || !slice.startsWith("/")) return false;
    path = `${slice}/${unit.id}`;
  }
  return systemd.cgroup(path) === "empty";
};

/**
 * Releases a settled unit's reservation: proves its cgroup empty, then resets it if it failed.
 * Returns why it could not, or undefined once nothing of it holds memory.
 */
export const releaseSettled = async (systemd: Systemd, unit: LedgerUnit): Promise<string | undefined> => {
  if (!(await provenEmpty(systemd, unit))) return `it is ${unit.active} and its cgroup is not proven empty`;
  if (unit.active !== "failed") return undefined;
  const { code } = await systemd.run(
    [systemd.systemctl, "--user", "reset-failed", unit.id],
    QUERY_TIMEOUT_MS,
  );
  return code === 0 ? undefined : `systemctl reset-failed exited ${code}`;
};

export type ScopeEnding =
  /** The unit is gone, or settled with an empty cgroup: its reservation is released. */
  | { readonly kind: "released"; readonly result: string }
  /** The unit is still loaded and keeps its reservation. */
  | { readonly kind: "held"; readonly result: string; readonly why: string }
  | { readonly kind: "unknown"; readonly detail: string };

/**
 * Ends a scope and reports how it ended. It first waits up to `selfSettleMs` for the scope to
 * end on its own (an OOM kill takes the whole scope down and records Result=oom-kill), then
 * stops whatever is left, such as a daemon the command started, and resets a failed unit once
 * its cgroup is proven empty. Anything it cannot prove leaves the unit loaded: fail closed.
 */
export const endScope = async (input: {
  readonly systemd: Systemd;
  readonly unit: string;
  readonly clock: Clock;
  readonly selfSettleMs: number;
}): Promise<ScopeEnding> => {
  const name = `${input.unit}.scope`;
  let result = "";
  const settled = async (limitMs: number): Promise<UnitState> => {
    const started = input.clock.now();
    while (true) {
      const state = await readUnit(input.systemd, name);
      if (state.kind === "known" && state.unit.loaded) result = state.unit.result;
      if (state.kind === "unknown" || !state.unit.loaded || !RUNNING_STATES.has(state.unit.active))
        return state;
      if (input.clock.now() - started >= limitMs) return state;
      await input.clock.sleep(POLL_MS);
    }
  };
  let state = await settled(input.selfSettleMs);
  if (state.kind === "unknown" || (state.unit.loaded && RUNNING_STATES.has(state.unit.active))) {
    await input.systemd.run([input.systemd.systemctl, "--user", "stop", name], STOP_TIMEOUT_MS);
    state = await settled(SETTLE_AFTER_STOP_MS);
  }
  if (state.kind === "unknown") return state;
  const { unit } = state;
  if (!unit.loaded) return { kind: "released", result };
  if (RUNNING_STATES.has(unit.active)) return { kind: "held", result, why: `it is still ${unit.active}` };
  const why = await releaseSettled(input.systemd, unit);
  return why === undefined ? { kind: "released", result } : { kind: "held", result, why };
};

export const oomMessage = (input: {
  readonly label: string;
  readonly unit: string;
  readonly caps: Reservation;
  readonly shared: number;
}) =>
  `[heavy] ${input.label}: scope ${input.unit} ended with Result=oom-kill: an OOM killer (its ` +
  `MemoryMax=${formatBytes(input.caps.memoryMax)} with MemorySwapMax=${formatBytes(input.caps.swapMax)}, ` +
  `${SLICE}'s MemoryMax=${formatBytes(input.shared)} shared by every heavy command, the kernel, or ` +
  `systemd-oomd) ended it. See journalctl --user -u ${input.unit}.scope and journalctl -u ` +
  `systemd-oomd. The host owner can raise one command's cap with ${HEAVY_ENV.memoryMax}.`;

export const uncappedNote = (label: string, why: string): string =>
  `[heavy] ${label}: ${why}, so it runs without the heavy-command pool or a memory cap`;
