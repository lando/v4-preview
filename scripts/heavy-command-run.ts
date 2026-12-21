/**
 * Supervises one heavy command: engagement, admission, its scope, and cleanup. Every host
 * effect arrives through `HeavyHost`, so the flow is testable without systemd.
 */
import { basename } from "node:path";
import { admit } from "./heavy-command-admission.ts";
import { type LedgerUnit, type Owner, holderDescription, scopeUnit } from "./heavy-command-ledger.ts";
import type { Pool } from "./heavy-command-lock.ts";
import {
  type Engagement,
  HEAVY_ENV,
  type HeavyRequest,
  type Reservation,
  engagement,
  reservation,
  sharedBytes,
} from "./heavy-command-plan.ts";
import {
  type CgroupState,
  type Clock,
  LAUNCH_FAILED,
  type RunCommand,
  type ScopeEnding,
  type Systemd,
  boundedRun,
  capSlice,
  endScope,
  literalArgs,
  managerReachable,
  oomMessage,
  scopeCommand,
  uncappedNote,
} from "./heavy-command-scope.ts";

type Env = Readonly<Record<string, string | undefined>>;

export type Exit =
  | { readonly kind: "code"; readonly code: number }
  | { readonly kind: "signal"; readonly signal: NodeJS.Signals | number };

export interface Workload {
  readonly pid: number;
  readonly kill: (signal: NodeJS.Signals) => void;
  readonly exited: Promise<Exit>;
}

export interface HeavyHost {
  readonly platform: NodeJS.Platform;
  readonly env: Env;
  readonly cwd: string;
  readonly pid: number;
  /** This process's start time (field 22 of /proc/self/stat). */
  readonly pidStart: string;
  /** This process's own invocation, for re-running it in a scope. */
  readonly self: {
    readonly execPath: string;
    readonly execArgv: readonly string[];
    readonly argv: readonly string[];
  };
  /** Resolves a command the way the shell would, against this host's PATH and cwd. */
  readonly which: (name: string) => string | null;
  readonly memTotal: () => number;
  readonly pool: (flock: string) => Pool;
  readonly run: RunCommand;
  /** Starts the workload with inherited stdio and no other descriptors. */
  readonly spawn: (command: readonly string[], env: Env) => Workload;
  /** Start time of a live process; undefined when no process has that pid or it is a zombie. */
  readonly processStart: (pid: number) => string | undefined;
  readonly cgroup: (controlGroup: string) => CgroupState;
  /** Subscribes to SIGINT, SIGTERM, and SIGHUP; returns the unsubscribe. */
  readonly onSignal: (listener: (signal: NodeJS.Signals) => void) => () => void;
  readonly clock: Clock;
  readonly stderr: (line: string) => void;
}

/** How long a started scope gets to prove its command runs. */
const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 20;
/** How long a forwarded signal gets before the whole scope is stopped. */
const SIGNAL_GRACE_MS = 5_000;
/** How long an OOM kill gets to settle the scope on its own before it is stopped. */
const OOM_SETTLE_MS = 2_000;
/** After a direct SIGKILL, how long before the wrapper stops waiting on a process stuck in the kernel. */
const KILL_WAIT_MS = 10_000;

const passThrough = async (host: HeavyHost, command: readonly string[], env: Env): Promise<Exit> => {
  const workload = host.spawn(command, env);
  const unsubscribe = host.onSignal((signal) => workload.kill(signal));
  try {
    return await workload.exited;
  } finally {
    unsubscribe();
  }
};

/** Scope cleanup is advisory: a failure is reported and never replaces the workload's exit. */
const bestEffort = async (
  host: HeavyHost,
  what: { readonly label: string; readonly task: string },
  work: () => void | Promise<void>,
): Promise<void> => {
  try {
    await work();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    host.stderr(`[heavy] ${what.label}: ${what.task} failed: ${error.message}`);
  }
};

interface Scope {
  readonly systemd: Systemd;
  readonly unit: string;
  readonly owner: Owner;
  readonly label: string;
  readonly caps: Reservation;
  readonly shared: number;
}

/** What is left to say about a scope after it ended, beyond an OOM kill. */
const endingNote = (scope: Scope, ending: ScopeEnding): string | undefined => {
  switch (ending.kind) {
    case "released":
      return undefined;
    case "held":
      return (
        `[heavy] ${scope.label}: scope ${scope.unit} keeps its reservation because ${ending.why}; ` +
        "admission releases it once systemd lets it go"
      );
    case "unknown":
      return (
        `[heavy] ${scope.label}: could not confirm scope ${scope.unit} ended (${ending.detail}); ` +
        "it keeps its reservation while it is loaded"
      );
    default:
      return ending satisfies never;
  }
};

const report = (host: HeavyHost, scope: Scope, ending: ScopeEnding): void => {
  if (ending.kind !== "unknown" && ending.result === "oom-kill") host.stderr(oomMessage(scope));
  const note = endingNote(scope, ending);
  if (note !== undefined) host.stderr(note);
};

interface Supervision {
  readonly running: () => boolean;
  readonly signalled: () => boolean;
  /** SIGKILLs the workload directly and bounds the wait for its exit. */
  readonly kill: (why: string) => void;
  /** The workload's exit, or undefined once the wait after a SIGKILL runs out. */
  readonly settled: Promise<Exit | undefined>;
  /** Waits for the workload, ends its scope, and returns how the workload ended. */
  readonly finish: () => Promise<Exit>;
}

/**
 * Watches a workload from the moment it is spawned. A signal is forwarded at once; if the
 * workload outlasts the grace, its scope is stopped, and if it outlasts that stop, it is
 * SIGKILLed directly. Nothing here waits without a bound once a signal has arrived.
 */
const supervise = (host: HeavyHost, workload: Workload, scope: Scope): Supervision => {
  let running = true;
  let signalled = false;
  let killing = false;
  const exited = workload.exited.then((exit) => {
    running = false;
    return exit;
  });
  let giveUp: () => void = () => {};
  const gaveUp = new Promise<undefined>((resolve) => {
    giveUp = () => resolve(undefined);
  });
  const settled = Promise.race([exited, gaveUp]);
  let ending: Promise<void> | undefined;
  const end = (selfSettleMs: number): Promise<void> => {
    ending ??= bestEffort(host, { label: scope.label, task: "scope cleanup" }, async () =>
      report(host, scope, await endScope({ ...scope, clock: host.clock, selfSettleMs })),
    );
    return ending;
  };
  const kill = (why: string): void => {
    if (!running || killing) return;
    killing = true;
    host.stderr(`[heavy] ${scope.label}: ${why}; sending SIGKILL to pid ${workload.pid}`);
    workload.kill("SIGKILL");
    host.clock.sleep(KILL_WAIT_MS).then(giveUp);
  };
  let graceArmed = false;
  const unsubscribe = host.onSignal((signal) => {
    signalled = true;
    workload.kill(signal);
    if (graceArmed) return;
    graceArmed = true;
    // Not awaited here: the exit path awaits the same stop through `end`.
    host.clock.sleep(SIGNAL_GRACE_MS).then(async () => {
      if (!running) return;
      await end(0);
      kill(`pid ${workload.pid} outlived the stop of scope ${scope.unit}`);
    });
  });
  return {
    running: () => running,
    signalled: () => signalled,
    kill,
    settled,
    finish: async () => {
      const exit = await settled;
      unsubscribe();
      if (exit === undefined) {
        host.stderr(
          `[heavy] ${scope.label}: pid ${workload.pid} did not exit after SIGKILL; leaving it to its scope`,
        );
        await end(0);
        return { kind: "signal", signal: "SIGKILL" };
      }
      // Stray children die and their memory is freed before the reservation is released.
      await end(
        exit.kind === "signal" && (exit.signal === "SIGKILL" || exit.signal === 9) ? OOM_SETTLE_MS : 0,
      );
      return exit;
    },
  };
};

type Launch =
  | { readonly kind: "ready"; readonly supervision: Supervision }
  | { readonly kind: "failed"; readonly supervision: Supervision | undefined; readonly why: string };

const exitText = (exit: Exit): string =>
  exit.kind === "code" ? `exit ${exit.code}` : `signal ${exit.signal}`;

/**
 * Runs holding the pool mutex: caps the slice, starts the scope, and waits, bounded, for its
 * command to run. A launcher that has not proven its scope running by the deadline is killed,
 * and its exit awaited, before the mutex is released, so it cannot register after a later
 * admission read the ledger.
 */
const startScope = async (
  host: HeavyHost,
  request: HeavyRequest,
  input: { readonly scope: Scope; readonly pool: Pool; readonly units: readonly LedgerUnit[] },
): Promise<Launch> => {
  const { scope, pool } = input;
  const sliceFailure = await capSlice(scope.systemd, {
    memoryMax: scope.shared,
    // Never below what a loaded scope may already swap, so no running command is squeezed.
    swapMax: Math.max(scope.caps.swapMax, ...input.units.map((unit) => unit.swapMax ?? 0)),
  });
  if (sliceFailure !== undefined) return { kind: "failed", supervision: undefined, why: sliceFailure };
  const description = holderDescription({
    reserve: scope.caps.reserve,
    worktree: basename(host.cwd),
    label: request.label,
    command: request.command.join(" "),
    startedAt: host.clock.now(),
  });
  const command = scopeCommand({
    ...scope,
    description,
    ready: pool.readyPath(scope.unit),
    command: request.command,
  });
  let launcher: Workload;
  try {
    launcher = host.spawn(command, { ...host.env, [HEAVY_ENV.held]: scope.unit });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return {
      kind: "failed",
      supervision: undefined,
      why: `systemd-run could not be spawned: ${error.message}`,
    };
  }
  const supervision = supervise(host, launcher, scope);
  const deadline = host.clock.now() + READY_TIMEOUT_MS;
  while (!pool.isReady(scope.unit)) {
    if (!supervision.running()) {
      if (pool.isReady(scope.unit)) break;
      const exit = await supervision.settled;
      const ended = exit === undefined ? "" : ` (${exitText(exit)})`;
      return { kind: "failed", supervision, why: `systemd-run ended${ended} before the command started` };
    }
    if (host.clock.now() >= deadline) {
      const limit = `${READY_TIMEOUT_MS / 1000}s`;
      supervision.kill(`scope ${scope.unit} did not start within ${limit}`);
      const exit = await supervision.settled;
      if (pool.isReady(scope.unit)) break;
      const why = `systemd-run did not start it within ${limit}${exit === undefined ? " and outlived SIGKILL" : ""}`;
      return { kind: "failed", supervision, why };
    }
    await host.clock.sleep(READY_POLL_MS);
  }
  return { kind: "ready", supervision };
};

const runLimited = async (
  host: HeavyHost,
  request: HeavyRequest,
  mode: Extract<Engagement, { readonly kind: "limited" }>,
): Promise<Exit> => {
  const memTotal = host.memTotal();
  const caps = reservation(request, memTotal, host.env);
  const run = boundedRun(host.run, host.clock);
  const probe: Systemd = {
    systemdRun: mode.systemdRun,
    systemctl: mode.systemctl,
    literal: [],
    run,
    cgroup: host.cgroup,
  };
  if (!(await managerReachable(probe))) {
    host.stderr(uncappedNote(request.label, "systemctl --user cannot reach a user manager"));
    return passThrough(host, request.command, { ...host.env, [HEAVY_ENV.held]: "uncapped" });
  }
  const pool = host.pool(mode.flock);
  const owner: Owner = { pid: host.pid, start: host.pidStart };
  const scope: Scope = {
    systemd: { ...probe, literal: await literalArgs(mode.systemdRun, run) },
    unit: scopeUnit(request.label, owner, crypto.randomUUID().slice(0, 8)),
    owner,
    label: request.label,
    caps,
    shared: sharedBytes(memTotal),
  };
  const launch = await admit({
    systemd: scope.systemd,
    clock: host.clock,
    stderr: host.stderr,
    processStart: host.processStart,
    pool,
    label: request.label,
    wanted: caps.reserve,
    shared: scope.shared,
    start: (units) => startScope(host, request, { scope, pool, units }),
  });
  const forget = () =>
    bestEffort(host, { label: request.label, task: "removing the ready marker" }, () =>
      pool.forget(scope.unit),
    );
  if (launch.kind === "ready") {
    const exit = await launch.supervision.finish();
    await forget();
    return exit;
  }
  const exit = await launch.supervision?.finish();
  const ran = pool.isReady(scope.unit);
  await forget();
  if (exit !== undefined && (ran || launch.supervision?.signalled())) return exit;
  // Once the pool is engaged, a command never runs outside a scope: that would put it in the
  // caller's cgroup, outside every reservation and cap.
  host.stderr(
    `[heavy] ${request.label}: could not start scope ${scope.unit}: ${launch.why}. The command did ` +
      "not run; any error systemd-run printed is above.",
  );
  return { kind: "code", code: LAUNCH_FAILED };
};

/**
 * Runs `command` inside its own memory-capped systemd scope once its reservation fits in the
 * host's shared budget. Passes straight through in CI, off Linux, and inside another heavy
 * command; runs uncapped, with a note, when flock(1) or systemd's tools are missing.
 */
export const runHeavyCommand = async (request: HeavyRequest, host: HeavyHost): Promise<Exit> => {
  const [name] = request.command;
  if (name === undefined || host.which(name) === null) {
    host.stderr(`heavy-command: ${name ?? ""}: command not found`);
    return { kind: "code", code: 127 };
  }
  const mode = engagement({ platform: host.platform, env: host.env, which: host.which });
  switch (mode.kind) {
    case "pass-through":
      return passThrough(host, request.command, host.env);
    case "uncapped":
      host.stderr(uncappedNote(request.label, `${mode.missing} is not installed`));
      return passThrough(host, request.command, { ...host.env, [HEAVY_ENV.held]: "uncapped" });
    case "limited":
      return runLimited(host, request, mode);
    default:
      return mode satisfies never;
  }
};

/** Re-runs this process in a scope, or returns undefined when the limiter would pass through. */
export const rerunSelf = (label: string, host: HeavyHost): Promise<Exit> | undefined =>
  engagement({ platform: host.platform, env: host.env, which: host.which }).kind === "pass-through"
    ? undefined
    : runHeavyCommand(
        { label, command: [host.self.execPath, ...host.self.execArgv, ...host.self.argv.slice(1)] },
        host,
      );
