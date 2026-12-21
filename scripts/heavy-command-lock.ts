/**
 * The heavy-command pool's only file state: a flock(1) mutex that serializes admission (read
 * the ledger, start a scope, see it running) and the ready markers that prove a scope's command
 * started. Its directory comes from the uid, never from the caller's environment, so every
 * shell of the user shares one pool. The mutex lives in an open file description that only the
 * admitting wrapper holds, so a wrapper killed mid-admission frees it.
 */
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export class PoolError extends Error {
  override readonly name = "PoolError";
}

export type Exclusive<T> = { readonly kind: "held"; readonly value: T } | { readonly kind: "busy" };

export interface Pool {
  /** Runs `round` holding the admission mutex, or reports it busy after a short wait. */
  readonly exclusive: <T>(round: () => Promise<T>) => Promise<Exclusive<T>>;
  /** The file a scope's command creates once it runs inside the scope. */
  readonly readyPath: (unit: string) => string;
  readonly isReady: (unit: string) => boolean;
  readonly forget: (unit: string) => void;
  /** Removes the ready markers of units no longer loaded, left by wrappers killed while starting. */
  readonly sweep: (loaded: ReadonlySet<string>) => void;
}

/** flock(1) exit code for "already locked"; it runs no command, so the code is unambiguous. */
const CONFLICT = 75;
/** Admission rounds are short and bounded; a waiter retries after this. */
const MUTEX_WAIT_SECONDS = 5;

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

const READY = /^(lando-heavy-.+)\.ready$/;

export const flockPool = (input: { readonly dir: string; readonly flock: string }): Pool => {
  const readyPath = (unit: string) => join(input.dir, `${unit}.ready`);
  const lockPath = join(input.dir, "pool.lock");
  return {
    exclusive: async (round) => {
      const fd = openSync(lockPath, "a", 0o600);
      try {
        // flock(1) locks the open file description on its fd 3, which this process keeps.
        const code = await Bun.spawn(
          [input.flock, "--wait", `${MUTEX_WAIT_SECONDS}`, "--conflict-exit-code", `${CONFLICT}`, "3"],
          { stdio: ["ignore", "ignore", "inherit", fd] },
        ).exited;
        if (code === CONFLICT) return { kind: "busy" };
        if (code !== 0) throw new PoolError(`flock exited ${code} on ${lockPath}`);
        return { kind: "held", value: await round() };
      } finally {
        closeSync(fd);
      }
    },
    readyPath,
    isReady: (unit) => existsSync(readyPath(unit)),
    forget: (unit) => rmSync(readyPath(unit), { force: true }),
    sweep: (loaded) => {
      for (const name of readdirSync(input.dir)) {
        const unit = READY.exec(name)?.[1];
        if (unit !== undefined && !loaded.has(unit)) rmSync(join(input.dir, name), { force: true });
      }
    },
  };
};
