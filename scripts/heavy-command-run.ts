/**
 * Orchestrates one heavy command: engagement, slot, scope, and how the scope ended.
 * Every host effect arrives through `HeavyHost`, so the flow is testable without real
 * slots or systemd.
 */
import { basename } from "node:path";
import { type Budget, HEAVY_ENV, budget, engagement } from "./heavy-command-plan.ts";
import type { RunCommand } from "./heavy-command-scope.ts";
import {
  oomMessage,
  scopeCommand,
  scopeUnit,
  scopesAvailable,
  settleScope,
  uncappedNote,
} from "./heavy-command-scope.ts";
import { type Clock, type SlotLocks, waitForSlot, waitingLine } from "./heavy-command-slots.ts";

type Env = Readonly<Record<string, string | undefined>>;

export type Exit =
  | { readonly kind: "code"; readonly code: number }
  | { readonly kind: "signal"; readonly signal: NodeJS.Signals | number };

export interface Workload {
  readonly pid: number;
  readonly exited: Promise<Exit>;
}

export interface HeavyHost {
  readonly platform: NodeJS.Platform;
  readonly env: Env;
  readonly cwd: string;
  readonly pid: number;
  readonly which: (name: string) => string | null;
  readonly memTotal: () => number;
  readonly locks: (flock: string) => SlotLocks;
  readonly run: RunCommand;
  /** Starts the workload with inherited stdio, `lockFd` as fd 3, and signals forwarded. */
  readonly spawn: (
    command: readonly string[],
    options: { readonly env: Env; readonly lockFd?: number },
  ) => Workload;
  readonly clock: Clock;
  readonly stderr: (line: string) => void;
}

export interface HeavyRequest {
  readonly label: string;
  readonly command: readonly string[];
}

const capped = async (
  host: HeavyHost,
  label: string,
  limits: Budget,
): Promise<{ readonly systemdRun: string; readonly systemctl: string } | undefined> => {
  const systemdRun = host.which("systemd-run");
  const systemctl = host.which("systemctl");
  if (systemdRun !== null && systemctl !== null && (await scopesAvailable(systemdRun, limits, host.run)))
    return { systemdRun, systemctl };
  host.stderr(uncappedNote(label));
  return undefined;
};

/**
 * Runs `command` holding one host-wide slot, inside its own memory-capped scope when systemd
 * user scopes work. Passes straight through in CI, off Linux, without flock(1), and when an
 * enclosing heavy command already holds a slot.
 */
export const runHeavyCommand = async (request: HeavyRequest, host: HeavyHost): Promise<Exit> => {
  const mode = engagement({ platform: host.platform, env: host.env, flock: host.which("flock") });
  if (mode.kind === "pass-through") return host.spawn(request.command, { env: host.env }).exited;
  const limits = budget(host.memTotal(), host.env);
  const scope = await capped(host, request.label, limits);
  const held = await waitForSlot({
    slots: limits.slots,
    locks: host.locks(mode.flock),
    clock: host.clock,
    report: (busy) =>
      host.stderr(waitingLine({ label: request.label, slots: limits.slots, busy, now: host.clock.now() })),
  });
  try {
    const unit = scopeUnit(request.label, host.pid, Math.random().toString(36).slice(2, 8));
    const command =
      scope === undefined
        ? request.command
        : scopeCommand({ systemdRun: scope.systemdRun, unit, budget: limits, command: request.command });
    const workload = host.spawn(command, {
      env: { ...host.env, [HEAVY_ENV.held]: `${held.slot}` },
      lockFd: held.fd,
    });
    held.publish({
      pid: workload.pid,
      worktree: basename(host.cwd),
      label: request.label,
      command: request.command.join(" "),
      startedAt: host.clock.now(),
    });
    const exit = await workload.exited;
    const succeeded = exit.kind === "code" && exit.code === 0;
    if (scope !== undefined && !succeeded) {
      const ending = await settleScope({
        systemctl: scope.systemctl,
        unit,
        run: host.run,
        clock: host.clock,
      });
      if (ending === "oom-kill") host.stderr(oomMessage(request.label, limits));
    }
    return exit;
  } finally {
    held.release();
  }
};
