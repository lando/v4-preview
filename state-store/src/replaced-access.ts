import { type FileHandle, stat } from "node:fs/promises";
import { platform } from "node:os";
import { toNamespacedPath } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";

/** Who may use a file: permission bits and group on POSIX, the DACL on Windows. */
export interface FileAccess {
  readonly mode: number;
  readonly gid: number;
  readonly dacl?: Uint8Array;
}

const DACL_SECURITY_INFORMATION = 4;

const ERROR_INSUFFICIENT_BUFFER = 122;
/** Invalid function, not supported, and call not implemented: this filesystem has no access lists. */
const NO_ACCESS_LISTS: ReadonlySet<number> = new Set([1, 50, 120]);
/** File not found and path not found. */
const MISSING: ReadonlySet<number> = new Set([2, 3]);

const windowsError = (action: "read" | "set", path: string, error: number): Error =>
  Object.assign(new Error(`Windows could not ${action} the access list of ${path} (error ${error}).`), {
    code: MISSING.has(error) ? "ENOENT" : "EACCES",
  });

const loadWindowsDacl = async () => {
  const { dlopen, ptr } = await import("bun:ffi");
  const { symbols } = dlopen("advapi32.dll", {
    GetFileSecurityW: { args: ["ptr", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    SetFileSecurityW: { args: ["ptr", "u32", "ptr"], returns: "i32" },
  });
  const { GetLastError } = dlopen("kernel32.dll", { GetLastError: { args: [], returns: "u32" } }).symbols;
  const wide = (path: string) => Buffer.from(`${toNamespacedPath(path)}\0`, "utf16le");
  return {
    /** Undefined when the filesystem has no access lists. */
    read: (path: string): Uint8Array | undefined => {
      const name = wide(path);
      const needed = new Uint32Array(1);
      const get = (descriptor: Buffer): number =>
        symbols.GetFileSecurityW(
          ptr(name),
          DACL_SECURITY_INFORMATION,
          ptr(descriptor),
          descriptor.length,
          ptr(needed),
        ) !== 0
          ? 0
          : GetLastError();
      let descriptor = Buffer.alloc(1024);
      let error = get(descriptor);
      if (error === ERROR_INSUFFICIENT_BUFFER) {
        descriptor = Buffer.alloc(needed[0] ?? 0);
        error = get(descriptor);
      }
      if (NO_ACCESS_LISTS.has(error)) return undefined;
      if (error !== 0) throw windowsError("read", path, error);
      // SetFileSecurityW keeps SE_DACL_AUTO_INHERITED only when SE_DACL_AUTO_INHERIT_REQ is set too.
      const control = descriptor.readUInt16LE(2);
      if ((control & 0x400) !== 0) descriptor.writeUInt16LE(control | 0x100, 2);
      return descriptor;
    },
    write: (path: string, descriptor: Uint8Array): void => {
      if (symbols.SetFileSecurityW(ptr(wide(path)), DACL_SECURITY_INFORMATION, ptr(descriptor)) !== 0) return;
      const error = GetLastError();
      if (!NO_ACCESS_LISTS.has(error)) throw windowsError("set", path, error);
    },
  };
};

let loadedDacl: ReturnType<typeof loadWindowsDacl> | undefined;
const windowsDacl = () => {
  loadedDacl ??= loadWindowsDacl();
  return loadedDacl;
};

const replacedAccess = async (path: string): Promise<FileAccess | undefined> => {
  const info = await stat(path);
  if (!info.isFile()) return undefined;
  const access = { mode: info.mode & 0o777, gid: info.gid };
  if (platform() !== "win32") return access;
  const dacl = (await windowsDacl()).read(path);
  return dacl === undefined ? access : { ...access, dacl };
};

/** Undefined when no regular file is there to replace; a link to anything else, or to nothing, has no access to copy. */
export const readFileAccess = (path: string): Promise<FileAccess | undefined> =>
  replacedAccess(path).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ELOOP")) return undefined;
    throw cause;
  });

/**
 * Give the POSIX file open as `handle` the group `gid` and return the mode it may then have. When the
 * user is not in that group, the file's own group gets only what everyone else has.
 */
export const adoptFileGroup = async (handle: FileHandle, gid: number, mode: number): Promise<number> => {
  const staged = await handle.stat();
  if (staged.gid === gid) return mode;
  try {
    await handle.chown(staged.uid, gid);
    return mode;
  } catch (cause) {
    if (!isErrnoCode(cause, "EPERM") && !isErrnoCode(cause, "EINVAL")) throw cause;
    return (mode & 0o707) | ((mode & 0o007) << 3);
  }
};

/** Give the file open as `handle` at `path` the access read from the file it replaces. */
export const applyFileAccess = async (
  handle: FileHandle,
  path: string,
  access: FileAccess,
): Promise<void> => {
  if (platform() === "win32") {
    if (access.dacl !== undefined) (await windowsDacl()).write(path, access.dacl);
    return;
  }
  const mode = await adoptFileGroup(handle, access.gid, access.mode);
  if (((await handle.stat()).mode & 0o777) !== mode) await handle.chmod(mode);
};

type AccessSource = { readonly fd: number; readonly mode: bigint; readonly gid: number };

/**
 * Make the empty folder open as `child` pass on what `parent` passes on to new files. False when that
 * can't be read or set, or `child` passes on more, so the caller creates the files in `parent` instead.
 */
export const inheritAccess = async (parent: AccessSource, child: FileHandle): Promise<boolean> => {
  try {
    const info = await child.stat();
    const setgid = (parent.mode & 0o2000n) !== 0n;
    if (!setgid && (info.mode & 0o2000) !== 0) return false;
    // Even without the bit: some mounts, and macOS, give new files the parent's group.
    if (info.gid !== parent.gid) await child.chown(info.uid, parent.gid);
    if (setgid) await child.chmod((info.mode & 0o777) | 0o2000);
    const { dlopen, ptr } = await import("bun:ffi");
    if (platform() === "darwin") {
      const { acl_get_fd } = dlopen("/usr/lib/libSystem.B.dylib", {
        acl_get_fd: { args: ["i32"], returns: "ptr" },
      }).symbols;
      return acl_get_fd(parent.fd) === null && acl_get_fd(child.fd) === null;
    }
    const lib = dlopen("libc.so.6", {
      flistxattr: { args: ["i32", "ptr", "u64"], returns: "i64" },
      fgetxattr: { args: ["i32", "ptr", "ptr", "u64"], returns: "i64" },
      fsetxattr: { args: ["i32", "ptr", "ptr", "u64", "i32"], returns: "i32" },
    }).symbols;
    const buffer = Buffer.alloc(65_536);
    const attributes = (fd: number): readonly string[] => {
      const size = Number(lib.flistxattr(fd, ptr(buffer), BigInt(buffer.length)));
      if (size < 0) throw new Error("The folder's extended attributes could not be listed.");
      return buffer.subarray(0, size).toString("latin1").split("\0");
    };
    const names = attributes(parent.fd);
    if (attributes(child.fd).some((name) => name === "system.posix_acl_default" && !names.includes(name)))
      return false;
    for (const name of names) {
      if (name.startsWith("system.") && !/^system\.posix_acl_(?:access|default)$/u.test(name)) return false;
      if (name !== "system.posix_acl_default" && name !== "security.selinux") continue;
      const key = Buffer.from(`${name}\0`);
      const size = Number(lib.fgetxattr(parent.fd, ptr(key), ptr(buffer), BigInt(buffer.length)));
      if (size < 0 || lib.fsetxattr(child.fd, ptr(key), ptr(buffer), BigInt(size), 0) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
};
