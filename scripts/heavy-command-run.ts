/**
 * Supervises one heavy command: engagement, admission, its scope, and cleanup. Every host
 * effect arrives through `HeavyHost`, so the flow is testable without systemd.
 */
import { basename } from "node:path";
import { admit } from "./heavy-command-admission.ts";
import { holderDescription } from "./heavy-command-ledger.ts";
import type { Pool } from "./heavy-command-lock.ts";
import {
  type Engagement,
  HEAVY_ENV,
  type Reservation,
  engagement,
  reservation,
  sharedBytes,
} from "./heavy-command-plan.ts";
import {
  type CgroupState,
  type Clock,
  type RunCommand,
  type ScopeEnding,
  type Systemd,
  endScope,
  literalArgs,
  oomMessage,
  scopeCommand,
  scopeUnit,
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
  /** Start time of a live process, or undefined when no process has that pid. */
  readonly processStart: (pid: number) => string | undefined;
  readonly cgroup: (controlGroup: string) => CgroupState;
  /** Subscribes to SIGINT, SIGTERM, and SIGHUP; returns the unsubscribe. */
  readonly onSignal: (listener: (signal: NodeJS.Signals) => void) => () => void;
  readonly clock: Clock;
  readonly stderr: (line: string) => void;
}

interface HeavyRequest {
  readonly label: string;
  readonly command: readonly string[];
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
  readonly label: string;
  readonly caps: Reservation;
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
    finish: async () => {
      const exit = await Promise.race([exited, gaveUp]);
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

/** Runs holding the pool mutex: starts the scope and waits, bounded, for its command to run. */
const startScope = async (
  host: HeavyHost,
  request: HeavyRequest,
  input: { readonly scope: Scope; readonly pool: Pool },
): Promise<{ readonly supervision: Supervision; readonly ready: boolean }> => {
  const { scope, pool } = input;
  const description = holderDescription({
    reserve: scope.caps.reserve,
    pid: host.pid,
    pidStart: host.pidStart,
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
  const supervision = supervise(
    host,
    host.spawn(command, { ...host.env, [HEAVY_ENV.held]: scope.unit }),
    scope,
  );
  const deadline = host.clock.now() + READY_TIMEOUT_MS;
  while (!pool.isReady(scope.unit)) {
    if (!supervision.running()) return { supervision, ready: pool.isReady(scope.unit) };
    if (host.clock.now() >= deadline) return { supervision, ready: false };
    await host.clock.sleep(READY_POLL_MS);
  }
  return { supervision, ready: true };
};

const exitText = (exit: Exit): string =>
  exit.kind === "code" ? `exit ${exit.code}` : `signal ${exit.signal}`;

const runLimited = async (
  host: HeavyHost,
  request: HeavyRequest,
  mode: Extract<Engagement, { readonly kind: "limited" }>,
): Promise<Exit> => {
  const memTotal = host.memTotal();
  const caps = reservation(request.label, memTotal, host.env);
  const systemd: Systemd = {
    systemdRun: mode.systemdRun,
    systemctl: mode.systemctl,
    literal: await literalArgs(mode.systemdRun, host.run),
    run: host.run,
    cgroup: host.cgroup,
  };
  const pool = host.pool(mode.flock);
  const scope: Scope = {
    systemd,
    unit: scopeUnit(request.label, host.pid, Math.random().toString(36).slice(2, 8)),
    label: request.label,
    caps,
  };
  const started = await admit({
    systemd,
    clock: host.clock,
    stderr: host.stderr,
    processStart: host.processStart,
    pool,
    label: request.label,
    wanted: caps.reserve,
    shared: sharedBytes(memTotal),
    start: () => startScope(host, request, { scope, pool }),
  });
  if (!started.ready)
    started.supervision.kill(`scope ${scope.unit} did not start within ${READY_TIMEOUT_MS / 1000}s`);
  const exit = await started.supervision.finish();
  const ran = started.ready || pool.isReady(scope.unit);
  await bestEffort(host, { label: request.label, task: "removing the ready marker" }, () =>
    pool.forget(scope.unit),
  );
  if (ran || started.supervision.signalled()) return exit;
  // The gate never ran, so neither did the command: running it uncapped cannot run it twice.
  host.stderr(
    uncappedNote(request.label, `systemd-run could not start scope ${scope.unit} (${exitText(exit)})`),
  );
  return passThrough(host, request.command, { ...host.env, [HEAVY_ENV.held]: "uncapped" });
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
