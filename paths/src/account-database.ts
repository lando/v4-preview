/**
 * The system's account database, asked the same way by every host safety check that needs it
 * (`engine/src/host/account-home.ts`, `private-group.ts`). It goes through `getent`, so directory
 * accounts (LDAP, sssd) resolve as they do for login, and reads `/etc/passwd` and `/etc/group`
 * only where a caller decides local files are enough. `getent` runs by absolute path with argv
 * only, no shell, and an empty environment, so it is safe in the walker that runs as root.
 * Each caller keeps its own fallback policy; this module only owns how the database is asked.
 */
import { lstatSync, readFileSync } from "node:fs";

const GETENT_PATHS = ["/usr/bin/getent", "/bin/getent"] as const;

export interface AccountDatabaseHost {
  /**
   * Whether `path` is there at all. A dangling symlink or an unreadable path counts as
   * present: only a plain absence may fall back to local files, never a broken `getent`
   * hiding directory accounts behind stub `/etc` entries.
   */
  readonly exists: (path: string) => boolean;
  /** Runs `argv` and returns its stdout, or undefined when it did not exit 0 in time. */
  readonly run: (argv: readonly [string, ...string[]], timeoutMs?: number) => string | undefined;
  readonly readPasswd: () => string | undefined;
  readonly readGroup: () => string | undefined;
}

const readSystemFile = (path: string) => (): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return undefined;
  }
};

export const systemAccountDatabaseHost: AccountDatabaseHost = {
  exists: (path) => {
    try {
      lstatSync(path);
      return true;
    } catch (error) {
      return !(error instanceof Error && "code" in error && error.code === "ENOENT");
    }
  },
  run: (argv, timeoutMs = 2_000) => {
    try {
      const child = Bun.spawnSync([...argv], {
        env: {},
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      });
      return child.exitCode === 0 ? child.stdout.toString() : undefined;
    } catch {
      // A getent that exists but cannot run proves nothing; callers fail closed.
      return undefined;
    }
  },
  readPasswd: readSystemFile("/etc/passwd"),
  readGroup: readSystemFile("/etc/group"),
};

/** The `getent` binary this host would run, when one is present. */
export const getentPath = (host: Pick<AccountDatabaseHost, "exists">): string | undefined =>
  GETENT_PATHS.find((path) => host.exists(path));

export interface PasswdEntry {
  readonly name: string;
  readonly uid: number;
  readonly gid: number;
  readonly home: string;
}

/** Every well-formed passwd line in `text`; malformed lines are ignored, as the system does. */
export const passwdEntries = (text: string): PasswdEntry[] =>
  text.split("\n").flatMap((line) => {
    const fields = line.split(":");
    const [name, , uid, gid, , home] = fields;
    if (fields.length < 7 || name === undefined || name.length === 0 || home === undefined) return [];
    if (uid === undefined || gid === undefined || !/^\d+$/u.test(uid) || !/^\d+$/u.test(gid)) return [];
    return [{ name, uid: Number(uid), gid: Number(gid), home }];
  });
