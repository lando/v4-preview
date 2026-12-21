/**
 * Host-wide heavy-command slots: one flock(1)-locked file per slot, shared by every
 * worktree of one user, plus a JSON sidecar describing the holder for waiters.
 *
 * The wrapper opens the slot file and asks flock(1) to lock that open file description,
 * then hands the same descriptor to the workload as fd 3. The lock lives as long as any
 * process holds the descriptor, so killing only the wrapper keeps the slot until the
 * workload exits.
 */
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { HEAVY_ENV } from "./heavy-command-plan.ts";

export interface Holder {
  readonly pid: number;
  readonly worktree: string;
  readonly label: string;
  readonly command: string;
  readonly startedAt: number;
}

export interface HeldSlot {
  readonly slot: number;
  readonly fd: number;
  readonly publish: (holder: Holder) => void;
  readonly release: () => void;
}

export type SlotAttempt =
  | { readonly kind: "acquired"; readonly held: HeldSlot }
  | { readonly kind: "busy"; readonly slot: number; readonly holder: Holder | undefined };

export type BusySlot = Extract<SlotAttempt, { readonly kind: "busy" }>;

export interface SlotLocks {
  /** Never blocks: takes the slot, or reports who holds it. */
  readonly tryAcquire: (slot: number) => Promise<SlotAttempt>;
}

export interface Clock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export class SlotLockError extends Error {
  override readonly name = "SlotLockError";
}

/** flock(1) exit code for "already locked"; it runs no command, so the code is unambiguous. */
const CONFLICT = 75;

export const slotDirectory = (env: Readonly<Record<string, string | undefined>>, uid: number): string => {
  const runtime = env.XDG_RUNTIME_DIR;
  return runtime?.startsWith("/") ? join(runtime, "lando-heavy") : `/tmp/lando-heavy-${uid}`;
};

export const prepareSlotDirectory = (dir: string, uid: number): void => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
    throw new SlotLockError(
      `${dir} must be a directory owned by uid ${uid} with mode 0700; remove it and run the command again`,
    );
};

const isHolder = (value: unknown): value is Holder =>
  typeof value === "object" &&
  value !== null &&
  "pid" in value &&
  typeof value.pid === "number" &&
  "worktree" in value &&
  typeof value.worktree === "string" &&
  "label" in value &&
  typeof value.label === "string" &&
  "command" in value &&
  typeof value.command === "string" &&
  "startedAt" in value &&
  typeof value.startedAt === "number";

const readHolder = (path: string, isAlive: (pid: number) => boolean): Holder | undefined => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(text);
  // A sidecar whose process is gone describes an earlier holder, not the current one.
  return isHolder(value) && isAlive(value.pid) ? value : undefined;
};

const heldSlot = (dir: string, slot: number, fd: number): HeldSlot => {
  const sidecar = join(dir, `slot-${slot}.json`);
  return {
    slot,
    fd,
    publish: (holder) => {
      const temporary = `${sidecar}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(holder), { mode: 0o600 });
      renameSync(temporary, sidecar);
    },
    // The sidecar goes first, while the slot is still ours, so it never describes the next holder.
    release: () => {
      rmSync(sidecar, { force: true });
      closeSync(fd);
    },
  };
};

export const flockSlotLocks = (input: {
  readonly dir: string;
  readonly flock: string;
  readonly isAlive: (pid: number) => boolean;
}): SlotLocks => ({
  tryAcquire: async (slot) => {
    const path = join(input.dir, `slot-${slot}.lock`);
    const fd = openSync(path, "a", 0o600);
    const locking = Bun.spawn([input.flock, "--nonblock", "--conflict-exit-code", `${CONFLICT}`, "3"], {
      stdio: ["ignore", "ignore", "inherit", fd],
    });
    const code = await locking.exited;
    if (code === 0) return { kind: "acquired", held: heldSlot(input.dir, slot, fd) };
    closeSync(fd);
    if (code !== CONFLICT) throw new SlotLockError(`flock exited ${code} while locking ${path}`);
    return { kind: "busy", slot, holder: readHolder(join(input.dir, `slot-${slot}.json`), input.isAlive) };
  },
});

const POLL_MS = 1_000;
const REPEAT_MS = 60_000;
/** A new holder publishes its sidecar milliseconds after it takes the slot. */
const PUBLISH_GRACE_MS = 2_000;

const holdersKey = (busy: readonly BusySlot[]): string =>
  busy.map(({ slot, holder }) => `${slot}:${holder?.pid ?? "?"}:${holder?.startedAt ?? "?"}`).join(",");

/**
 * Polls every slot until one is free. `report` hears the holders whenever they change
 * and at least once a minute, so a waiter never looks hung. A holder still publishing its
 * sidecar is not a change until the grace runs out.
 */
export const waitForSlot = async (input: {
  readonly slots: number;
  readonly locks: SlotLocks;
  readonly clock: Clock;
  readonly report: (busy: readonly BusySlot[]) => void;
}): Promise<HeldSlot> => {
  let reported: { readonly key: string; readonly at: number } | undefined;
  let observed = { key: "", since: input.clock.now() };
  while (true) {
    const busy: BusySlot[] = [];
    for (let slot = 0; slot < input.slots; slot++) {
      const attempt = await input.locks.tryAcquire(slot);
      if (attempt.kind === "acquired") return attempt.held;
      busy.push(attempt);
    }
    const key = holdersKey(busy);
    const now = input.clock.now();
    if (key !== observed.key) observed = { key, since: now };
    const settled =
      busy.every(({ holder }) => holder !== undefined) || now - observed.since >= PUBLISH_GRACE_MS;
    const changed = settled && reported?.key !== key;
    if (changed || (reported !== undefined && now - reported.at >= REPEAT_MS)) {
      input.report(busy);
      reported = { key, at: now };
    }
    await input.clock.sleep(POLL_MS);
  }
};

const elapsed = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  return m > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
};

const shortCommand = (command: string): string =>
  command.length > 100 ? `${command.slice(0, 99)}…` : command;

export const waitingLine = (input: {
  readonly label: string;
  readonly slots: number;
  readonly busy: readonly BusySlot[];
  readonly now: number;
}): string => {
  const holders = input.busy.map(({ slot, holder }) =>
    holder === undefined
      ? `slot ${slot + 1} held, holder unknown`
      : `slot ${slot + 1} held by pid ${holder.pid} in ${holder.worktree}: ${holder.label} (${shortCommand(holder.command)}) for ${elapsed(input.now - holder.startedAt)}`,
  );
  const slots = `${input.slots} heavy-command slot${input.slots === 1 ? "" : "s"}`;
  return `[heavy] ${input.label} is waiting: all ${slots} busy (override: ${HEAVY_ENV.slots}); ${holders.join("; ")}`;
};
