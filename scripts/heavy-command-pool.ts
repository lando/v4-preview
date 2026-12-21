/**
 * The flock(1)-backed heavy-command pool of one user. Its directory comes from the uid, never
 * from the caller's environment, so every shell of the user shares one pool.
 *
 * Each slot is a lock file. The supervising wrapper opens it and asks flock(1) to lock that
 * open file description, then keeps the descriptor to itself: the workload never inherits
 * it, so a daemon the workload leaves behind cannot pin the slot. A sidecar per slot names the
 * holder and its scope; it is advisory, and a malformed one reads as an unknown holder.
 */
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type Budget, parseBudget } from "./heavy-command-plan.ts";
import type { HeldSlot, Holder, Pool, SlotAttempt } from "./heavy-command-slots.ts";

export class PoolError extends Error {
  override readonly name = "PoolError";
}

/** flock(1) exit code for "already locked"; it runs no command, so the code is unambiguous. */
const CONFLICT = 75;
const MUTEX_WAIT_SECONDS = 30;

/** `/run/user/<uid>/lando-heavy` when the user's runtime directory is theirs, else `/tmp/lando-heavy-<uid>`. */
export const poolDirectory = (uid: number, ownerOf: (path: string) => number | undefined): string => {
  const runtime = `/run/user/${uid}`;
  return ownerOf(runtime) === uid ? join(runtime, "lando-heavy") : `/tmp/lando-heavy-${uid}`;
};

export const preparePoolDirectory = (dir: string, uid: number): void => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
    throw new PoolError(`${dir} must be a directory owned by uid ${uid} with mode 0700; remove it and retry`);
};

/** Reads an advisory record; one that is missing or not a file reads as none. */
const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "EISDIR"))
      return undefined;
    throw error;
  }
};

const parseJson = (text: string | undefined): unknown => {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

const parseHolder = (value: unknown): Holder | undefined =>
  typeof value === "object" &&
  value !== null &&
  "pid" in value &&
  typeof value.pid === "number" &&
  "unit" in value &&
  (typeof value.unit === "string" || value.unit === null) &&
  "workloadPid" in value &&
  typeof value.workloadPid === "number" &&
  "worktree" in value &&
  typeof value.worktree === "string" &&
  "label" in value &&
  typeof value.label === "string" &&
  "command" in value &&
  typeof value.command === "string" &&
  "startedAt" in value &&
  typeof value.startedAt === "number"
    ? {
        pid: value.pid,
        unit: value.unit,
        workloadPid: value.workloadPid,
        worktree: value.worktree,
        label: value.label,
        command: value.command,
        startedAt: value.startedAt,
      }
    : undefined;

const writeAtomically = (path: string, value: unknown): void => {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
};

/** Locks the open file `fd` with flock(1); the lock lives as long as this process keeps `fd`. */
const lockDescriptor = async (flock: string, fd: number, wait: readonly string[]): Promise<number> =>
  Bun.spawn([flock, ...wait, "--conflict-exit-code", `${CONFLICT}`, "3"], {
    stdio: ["ignore", "ignore", "inherit", fd],
  }).exited;

export interface HolderChecks {
  readonly isAlive: (pid: number) => boolean;
  /** Whether `pid` still runs inside `unit`; guards a record against pid reuse. */
  readonly inScope: (pid: number, unit: string) => boolean;
}

export const flockPool = (input: { readonly dir: string; readonly flock: string } & HolderChecks): Pool => {
  const lockPath = (slot: number) => join(input.dir, `slot-${slot}.lock`);
  const sidecarPath = (slot: number) => join(input.dir, `slot-${slot}.json`);
  const current = (holder: Holder | undefined): Holder | undefined =>
    holder !== undefined &&
    input.isAlive(holder.pid) &&
    (holder.unit === null || input.inScope(holder.workloadPid, holder.unit))
      ? holder
      : undefined;
  const held = (slot: number, fd: number): HeldSlot => ({
    slot,
    previous: parseHolder(parseJson(readText(sidecarPath(slot)))),
    publish: (holder) => writeAtomically(sidecarPath(slot), holder),
    // The record goes first, while the slot is still ours, so it never describes the next holder.
    release: () => {
      try {
        rmSync(sidecarPath(slot), { force: true });
      } finally {
        closeSync(fd);
      }
    },
  });
  return {
    exclusive: async (round) => {
      const fd = openSync(join(input.dir, "pool.lock"), "a", 0o600);
      try {
        const code = await lockDescriptor(input.flock, fd, ["--wait", `${MUTEX_WAIT_SECONDS}`]);
        if (code === CONFLICT)
          throw new PoolError(`another heavy command held the pool lock for ${MUTEX_WAIT_SECONDS}s`);
        if (code !== 0) throw new PoolError(`flock exited ${code} on the pool lock in ${input.dir}`);
        return await round();
      } finally {
        closeSync(fd);
      }
    },
    recorded: () => parseBudget(parseJson(readText(join(input.dir, "pool.json")))),
    record: (budget: Budget) => writeAtomically(join(input.dir, "pool.json"), budget),
    active: async () => {
      const slots = readdirSync(input.dir).filter((name) => /^slot-\d+\.lock$/.test(name));
      for (const name of slots) {
        const probe = [
          input.flock,
          "--nonblock",
          "--conflict-exit-code",
          `${CONFLICT}`,
          join(input.dir, name),
          "true",
        ];
        if ((await Bun.spawn(probe, { stdio: ["ignore", "ignore", "inherit"] }).exited) === CONFLICT)
          return true;
      }
      return false;
    },
    tryAcquire: async (slot): Promise<SlotAttempt> => {
      const fd = openSync(lockPath(slot), "a", 0o600);
      const code = await lockDescriptor(input.flock, fd, ["--nonblock"]);
      if (code === 0) return { kind: "acquired", held: held(slot, fd) };
      closeSync(fd);
      if (code !== CONFLICT) throw new PoolError(`flock exited ${code} while locking ${lockPath(slot)}`);
      return { kind: "busy", slot, holder: current(parseHolder(parseJson(readText(sidecarPath(slot))))) };
    },
  };
};
