/**
 * Supervises one heavy command: engagement, admission to the pool, its scope, and cleanup.
 * Every host effect arrives through `HeavyHost`, so the flow is testable without real slots
 * or systemd.
 */
import { basename } from "node:path";
import {
  type Budget,
  HEAVY_ENV,
  budget,
  engagement,
  formatBytes,
  ignoredOverrides,
} from "./heavy-command-plan.ts";
import {
  type RunCommand,
  type ScopeEnding,
  type ScopeTools,
  endScope,
  oomMessage,
  probeScopes,
  scopeCommand,
  scopeUnit,
  uncappedNote,
} from "./heavy-command-scope.ts";
import { type Clock, type HeldSlot, type Pool, admit, waitingLine } from "./heavy-command-slots.ts";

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
  /** This process's own invocation, for re-running it under a slot. */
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
  /** Subscribes to SIGINT, SIGTERM, and SIGHUP; returns the unsubscribe. */
  readonly onSignal: (listener: (signal: NodeJS.Signals) => void) => () => void;
  readonly clock: Clock;
  readonly stderr: (line: string) => void;
}

export interface HeavyRequest {
  readonly label: string;
  readonly command: readonly string[];
}

/** How long a forwarded signal gets before the whole scope is stopped. */
const SIGNAL_GRACE_MS = 5_000;
/** How long an OOM kill gets to finish on its own before the scope is stopped. */
const OOM_SETTLE_MS = 2_000;

const passThrough = async (host: HeavyHost, command: readonly string[]): Promise<Exit> => {
  const workload = host.spawn(command, host.env);
  const unsubscribe = host.onSignal((signal) => workload.kill(signal));
  try {
    return await workload.exited;
  } finally {
    unsubscribe();
  }
};

const scopeTools = async (host: HeavyHost, label: string, caps: Budget): Promise<ScopeTools | undefined> => {
  const systemdRun = host.which("systemd-run");
  const systemctl = host.which("systemctl");
  const tools =
    systemdRun === null || systemctl === null
      ? undefined
      : await probeScopes({ systemdRun, systemctl }, caps, host.run);
  if (tools === undefined) host.stderr(uncappedNote(label));
  return tools;
};

/** What is left to say about a scope after it ended, beyond an OOM kill. */
const cleanupNote = (label: string, unit: string, ending: ScopeEnding): string | undefined => {
  switch (ending.kind) {
    case "ended":
      return ending.cleared
        ? undefined
        : `[heavy] ${label}: run systemctl --user reset-failed ${unit}.scope to clear it`;
    case "running":
      return `[heavy] ${label}: scope ${unit} is still stopping`;
    case "unknown":
      return `[heavy] ${label}: could not confirm scope ${unit} stopped (${ending.detail})`;
    default:
      return ending satisfies never;
  }
};

/** Scope cleanup and slot records are advisory: a failure is reported, never replaces the exit. */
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

/** A slot whose last holder's wrapper died may still have that holder's scope running. */
const stopOrphan = async (
  host: HeavyHost,
  label: string,
  tools: ScopeTools,
  held: HeldSlot,
): Promise<void> => {
  const unit = held.previous?.unit;
  if (unit === undefined || unit === null) return;
  const ending = await endScope({ tools, unit, run: host.run, clock: host.clock, selfSettleMs: 0 });
  if (ending.kind === "ended" && ending.stopped)
    host.stderr(
      `[heavy] ${label}: stopped scope ${unit} of ${held.previous?.label}, whose wrapper (pid ${held.previous?.pid}) is gone`,
    );
  const note = cleanupNote(label, unit, ending);
  if (note !== undefined) host.stderr(note);
};

const supervise = async (
  host: HeavyHost,
  request: HeavyRequest,
  admission: { readonly held: HeldSlot; readonly budget: Budget; readonly tools: ScopeTools | undefined },
): Promise<Exit> => {
  const { held, tools } = admission;
  const nonce = Math.random().toString(36).slice(2, 8);
  const scope = tools === undefined ? undefined : { tools, unit: scopeUnit(request.label, host.pid, nonce) };
  const command =
    scope === undefined
      ? request.command
      : scopeCommand({ ...scope, budget: admission.budget, command: request.command });
  const workload = host.spawn(command, { ...host.env, [HEAVY_ENV.held]: `${held.slot}` });
  let running = true;
  const stop = (selfSettleMs: number) =>
    scope === undefined
      ? Promise.resolve()
      : bestEffort(host, { label: request.label, task: "scope cleanup" }, async () => {
          const ending = await endScope({ ...scope, run: host.run, clock: host.clock, selfSettleMs });
          if (ending.kind === "ended" && ending.result === "oom-kill")
            host.stderr(oomMessage({ label: request.label, unit: scope.unit, budget: admission.budget }));
          const note = cleanupNote(request.label, scope.unit, ending);
          if (note !== undefined) host.stderr(note);
        });
  let stopping: Promise<void> | undefined;
  const stopOnce = (selfSettleMs: number) => {
    stopping ??= stop(selfSettleMs);
    return stopping;
  };
  let graceArmed = false;
  const unsubscribe = host.onSignal((signal) => {
    workload.kill(signal);
    if (graceArmed) return;
    graceArmed = true;
    // Not awaited here: the exit path below awaits a stop this timer started.
    host.clock.sleep(SIGNAL_GRACE_MS).then(() => (running ? stopOnce(0) : undefined));
  });
  await bestEffort(host, { label: request.label, task: "publishing the slot record" }, () =>
    held.publish({
      pid: host.pid,
      unit: scope?.unit ?? null,
      workloadPid: workload.pid,
      worktree: basename(host.cwd),
      label: request.label,
      command: request.command.join(" "),
      startedAt: host.clock.now(),
    }),
  );
  const exit = await workload.exited;
  running = false;
  unsubscribe();
  // Stray children die and their memory is freed before the slot is released.
  await stopOnce(
    exit.kind === "signal" && (exit.signal === "SIGKILL" || exit.signal === 9) ? OOM_SETTLE_MS : 0,
  );
  return exit;
};

/**
 * Runs `command` holding one slot of the host-wide pool, inside its own memory-capped scope
 * when systemd user scopes work. Passes straight through in CI, off Linux, without flock(1),
 * and when an enclosing heavy command already holds a slot.
 */
export const runHeavyCommand = async (request: HeavyRequest, host: HeavyHost): Promise<Exit> => {
  const [name] = request.command;
  if (name === undefined || host.which(name) === null) {
    host.stderr(`heavy-command: ${name ?? ""}: command not found`);
    return { kind: "code", code: 127 };
  }
  const mode = engagement({ platform: host.platform, env: host.env, flock: host.which("flock") });
  if (mode.kind === "pass-through") return passThrough(host, request.command);
  const fresh = budget(host.memTotal(), host.env);
  const tools = await scopeTools(host, request.label, fresh);
  const { held, budget: pool } = await admit({
    pool: host.pool(mode.flock),
    fresh,
    clock: host.clock,
    report: (busy, running) =>
      host.stderr(waitingLine({ label: request.label, slots: running.slots, busy, now: host.clock.now() })),
    joined: (running) => {
      const ignored = ignoredOverrides(host.env, running);
      if (ignored.length > 0)
        host.stderr(
          `[heavy] ${request.label}: ${ignored.join(", ")} ignored; the running pool keeps ${running.slots} slot(s), ` +
            `MemoryMax=${formatBytes(running.memoryMax)}, MemorySwapMax=${formatBytes(running.swapMax)} until it is idle`,
        );
    },
  });
  try {
    if (tools !== undefined)
      await bestEffort(host, { label: request.label, task: "stopping an orphaned scope" }, () =>
        stopOrphan(host, request.label, tools, held),
      );
    return await supervise(host, request, { held, budget: pool, tools });
  } finally {
    await bestEffort(host, { label: request.label, task: "releasing the slot" }, held.release);
  }
};

/** Re-runs this process under a slot, or returns undefined when the limiter would pass through. */
export const rerunSelf = (label: string, host: HeavyHost): Promise<Exit> | undefined =>
  engagement({ platform: host.platform, env: host.env, flock: host.which("flock") }).kind === "pass-through"
    ? undefined
    : runHeavyCommand(
        { label, command: [host.self.execPath, ...host.self.execArgv, ...host.self.argv.slice(1)] },
        host,
      );
