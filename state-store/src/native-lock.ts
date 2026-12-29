import {
  type Stats,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  unlinkSync,
} from "node:fs";
import { platform } from "node:os";
import { toNamespacedPath } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";
import { Context } from "effect";

type Ffi = typeof import("bun:ffi");
type Mode = "exclusive" | "shared";
type Attempt = "acquired" | "contended" | "interrupted";
type OpenNativeLock = (path: string, intent?: "acquire" | "probe") => NativeLockHandle;

export interface NativeLockHandle {
  readonly created: boolean;
  readonly tryLock: (mode: Mode) => Attempt;
  readonly withRecord: <A>(use: (fd: number) => A) => A;
  readonly verifyIdentity: () => boolean;
  readonly unlinkIfCurrent?: () => void;
  readonly unlock: () => void;
  readonly close: () => void;
}

export class UnsafeSentinelError extends Error {}
export class NativeLockError extends Error {
  constructor(
    message: string,
    readonly windowsStatus?: number,
  ) {
    super(message);
  }
}

export const lockPathMayBeDisappearing = (cause: unknown): boolean =>
  isErrnoCode(cause, "ENOENT") ||
  (platform() === "win32" &&
    (isErrnoCode(cause, "EACCES") ||
      isErrnoCode(cause, "EPERM") ||
      (cause instanceof NativeLockError &&
        (cause.windowsStatus === 3 || cause.windowsStatus === 5 || cause.windowsStatus === 303))));

/** False when the file was unlinked after its path resolved (a POSIX holder releasing), so the caller retries. */
export const checkSentinel = (stat: ReturnType<typeof lstatSync>): boolean => {
  if (stat === undefined) throw new UnsafeSentinelError("the file disappeared");
  if (stat.isSymbolicLink()) throw new UnsafeSentinelError("a symbolic link");
  if (!stat.isFile()) throw new UnsafeSentinelError("not a regular file");
  if (stat.nlink === 0) return false;
  if (stat.nlink !== 1) throw new UnsafeSentinelError("hard-linked to another file");
  if (process.getuid !== undefined && stat.uid !== process.getuid())
    throw new UnsafeSentinelError("owned by another user");
  return true;
};

export const posix = ({ dlopen, read }: Pick<Ffi, "dlopen" | "read">, darwin: boolean) => {
  const flockSignature = { args: ["i32", "i32"], returns: "i32" } as const;
  const errnoSignature = { args: [], returns: "ptr" } as const;
  const { flock, errnoLocation } = darwin
    ? (() => {
        const { symbols } = dlopen("libSystem.B.dylib", { flock: flockSignature, __error: errnoSignature });
        return { flock: symbols.flock, errnoLocation: symbols.__error };
      })()
    : (() => {
        const { symbols } = dlopen("libc.so.6", { flock: flockSignature, __errno_location: errnoSignature });
        return { flock: symbols.flock, errnoLocation: symbols.__errno_location };
      })();
  const errno = () => {
    const location = errnoLocation();
    if (location === null) throw new Error("Unable to read flock errno");
    return read.i32(location, 0);
  };
  const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const open: OpenNativeLock = (path, intent = "acquire") => {
    let created = false;
    let fd: number;
    if (intent === "probe") {
      fd = openSync(path, flags | constants.O_RDONLY);
    } else {
      try {
        fd = openSync(path, flags | constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
        created = true;
      } catch (cause) {
        if (!isErrnoCode(cause, "EEXIST")) throw cause;
        fd = openSync(path, flags | constants.O_RDWR);
      }
    }
    const checkPrivate = (stat: Stats) => {
      if (!checkSentinel(stat)) return false;
      if ((stat.mode & 0o077) !== 0) throw new UnsafeSentinelError("accessible to other users");
      return true;
    };
    try {
      const opened = fstatSync(fd);
      if (opened.nlink !== 0) checkPrivate(opened);
      if (created) fchmodSync(fd, 0o600);
    } catch (cause) {
      closeSync(fd);
      throw cause;
    }
    return {
      created,
      verifyIdentity: () => {
        const held = fstatSync(fd);
        const named = lstatSync(path, { throwIfNoEntry: false });
        if (named === undefined || !checkPrivate(named) || !checkPrivate(held)) return false;
        return held.dev === named.dev && held.ino === named.ino;
      },
      unlinkIfCurrent: () => {
        const held = fstatSync(fd);
        const named = lstatSync(path, { throwIfNoEntry: false });
        if (named === undefined || held.dev !== named.dev || held.ino !== named.ino) return;
        try {
          unlinkSync(path);
        } catch (cause) {
          if (!isErrnoCode(cause, "ENOENT")) throw cause;
        }
      },
      withRecord: (use) => use(fd),
      tryLock: (mode) => {
        if (flock(fd, (mode === "shared" ? 1 : 2) | 4) === 0) return "acquired";
        const error = errno();
        if (error === (darwin ? 35 : 11)) return "contended";
        if (error === 4) return "interrupted";
        throw new NativeLockError(`flock failed (errno ${error})`);
      },
      unlock: () => {
        if (flock(fd, 8) !== 0) throw new Error(`flock unlock failed (errno ${errno()})`);
      },
      close: () => closeSync(fd),
    };
  };
  return open;
};

export const windows = ({ dlopen, ptr }: Pick<Ffi, "dlopen" | "ptr">) => {
  if (process.arch !== "x64" && process.arch !== "arm64") throw new Error("LockFileEx requires Win64");
  const { symbols } = dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
    GetFileInformationByHandle: { args: ["u64", "ptr"], returns: "i32" },
    LockFileEx: { args: ["u64", "u32", "u32", "u32", "u32", "ptr"], returns: "i32" },
    UnlockFileEx: { args: ["u64", "u32", "u32", "u32", "ptr"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  });
  const open: OpenNativeLock = (path, intent = "acquire") => {
    // Probes use GENERIC_READ and OPEN_EXISTING instead of READ|WRITE and OPEN_ALWAYS.
    // Both deny FILE_SHARE_DELETE and refuse reparse traversal and handle inheritance.
    const name = Buffer.from(`${toNamespacedPath(path)}\0`, "utf16le");
    const probe = intent === "probe";
    const handle = symbols.CreateFileW(
      ptr(name),
      probe ? 0x80000000 : 0xc0000000,
      3,
      null,
      probe ? 3 : 4,
      0x00200000,
      0n,
    );
    const status = symbols.GetLastError();
    if (handle === 0xffff_ffff_ffff_ffffn) {
      const error = new NativeLockError(`CreateFileW failed (Win32 ${status})`, status);
      if (probe && (status === 2 || status === 3)) throw Object.assign(error, { code: "ENOENT" });
      throw error;
    }
    const close = () => {
      if (symbols.CloseHandle(handle) === 0)
        throw new Error(`CloseHandle failed (Win32 ${symbols.GetLastError()})`);
    };
    try {
      const info = Buffer.alloc(52);
      if (symbols.GetFileInformationByHandle(handle, ptr(info)) === 0)
        throw new NativeLockError(`GetFileInformationByHandle failed (Win32 ${symbols.GetLastError()})`);
      if ((info.readUInt32LE(0) & 0x400) !== 0) throw new UnsafeSentinelError("a reparse point");
      if (info.readUInt32LE(40) !== 1) throw new UnsafeSentinelError("hard-linked to another file");
      checkSentinel(lstatSync(path));
    } catch (cause) {
      close();
      throw cause;
    }
    // Win64 OVERLAPPED, locking byte 2^32 only. Diagnostic I/O uses a separate
    // node:fs handle at offset zero and never touches the locked region.
    const overlapped = Buffer.alloc(32);
    overlapped.writeUInt32LE(1, 20);
    return {
      created: !probe && status !== 183, // ERROR_ALREADY_EXISTS
      verifyIdentity: () => checkSentinel(lstatSync(path)),
      withRecord: (use) => {
        const fd = openSync(path, constants.O_RDWR);
        try {
          return use(fd);
        } finally {
          closeSync(fd);
        }
      },
      tryLock: (mode) => {
        if (symbols.LockFileEx(handle, mode === "exclusive" ? 3 : 1, 0, 1, 0, ptr(overlapped)) !== 0)
          return "acquired";
        const error = symbols.GetLastError();
        if (error === 33) return "contended"; // ERROR_LOCK_VIOLATION
        throw new NativeLockError(`LockFileEx failed (Win32 ${error})`);
      },
      unlock: () => {
        if (symbols.UnlockFileEx(handle, 0, 1, 0, ptr(overlapped)) === 0)
          throw new Error(`UnlockFileEx failed (Win32 ${symbols.GetLastError()})`);
      },
      close,
    };
  };
  return open;
};

let bindings: Promise<OpenNativeLock> | undefined;
const loadNativeLock = async (): Promise<OpenNativeLock> => {
  const ffi = await import("bun:ffi");
  switch (platform()) {
    case "linux":
      return posix(ffi, false);
    case "darwin":
      return posix(ffi, true);
    case "win32":
      return windows(ffi);
    default:
      throw new Error(`No native advisory locking support on ${platform()}`);
  }
};

export const nativeLock = (): Promise<OpenNativeLock> => (bindings ??= loadNativeLock());

export const NativeLockLoader = Context.Reference<typeof nativeLock>("@lando/state-store/NativeLockLoader", {
  defaultValue: () => nativeLock,
});
