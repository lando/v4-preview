import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute as hostAbsolute, posix, win32 } from "node:path";
import { errnoCode } from "@lando/sdk/errors";
import type { HostPlatform } from "@lando/sdk/schema";
import { Effect } from "effect";

export type DataRootState = "present" | "missing" | "unknown";

/** Whether an engine endpoint addresses a socket on this host's filesystem. */
export const isLocalEngineEndpoint = (endpoint: string | undefined): boolean =>
  endpoint !== undefined &&
  (endpoint.startsWith("/") ||
    endpoint.startsWith("unix:///") ||
    endpoint.startsWith("\\\\.\\pipe\\") ||
    /^npipe:\/\/\/{0,2}\.\/pipe\//u.test(endpoint));

const cleanAbsolutePath = (value: string, platform: HostPlatform): boolean => {
  if (value.length === 0 || value.includes("\0") || !hostAbsolute(value)) return false;
  if (/^[\\/]{2}/u.test(value)) return false;
  if (value.split(/[\\/]/u).some((segment) => segment === "." || segment === "..")) return false;
  return platform === "win32"
    ? /^[A-Za-z]:[\\/]/u.test(value) && win32.isAbsolute(value)
    : posix.isAbsolute(value) && value.startsWith("/");
};

const isFilesystemRoot = (value: string, platform: HostPlatform): boolean =>
  platform === "win32" ? win32.parse(value).root === value : posix.parse(value).root === value;

const parentOf = (value: string, platform: HostPlatform): string =>
  platform === "win32" ? win32.dirname(value) : posix.dirname(value);

const ownedByCurrentUser = (uid: number, platform: HostPlatform): boolean => {
  if (platform === "win32") return true;
  const self = process.getuid?.();
  return self !== undefined && uid === self;
};

const classifyExpiredPath = async (dataRoot: string, platform: HostPlatform): Promise<DataRootState> => {
  let candidate = dataRoot;
  while (true) {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(candidate);
    } catch (error) {
      const code = errnoCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") return "unknown";
      const parent = parentOf(candidate, platform);
      if (parent === candidate) return "unknown";
      candidate = parent;
      continue;
    }
    if (info.isSymbolicLink()) {
      let resolved: string;
      let target: Awaited<ReturnType<typeof stat>>;
      try {
        resolved = await realpath(candidate);
        target = await stat(resolved);
      } catch {
        return "unknown";
      }
      if (isFilesystemRoot(candidate, platform) || isFilesystemRoot(resolved, platform)) return "unknown";
      return ownedByCurrentUser(target.uid, platform) ? "missing" : "unknown";
    }
    if (isFilesystemRoot(candidate, platform)) return "unknown";
    return ownedByCurrentUser(info.uid, platform) ? "missing" : "unknown";
  }
};

const classifyDataRoot = async (dataRoot: string, platform: HostPlatform): Promise<DataRootState> => {
  if (!cleanAbsolutePath(dataRoot, platform)) return "unknown";
  try {
    const info = await stat(dataRoot);
    return info.isDirectory() ? "present" : "unknown";
  } catch (error) {
    const code = errnoCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") return "unknown";
    return classifyExpiredPath(dataRoot, platform);
  }
};

/**
 * Classifies a recorded Lando data root as present, missing, or unknown. Only verified `ENOENT` or
 * `ENOTDIR` on a clean absolute path with no dangling symlink on it, whose deepest existing ancestor
 * is below the filesystem root and owned by the current user, proves `missing`.
 */
export const dataRootStateOf = (
  dataRoot: string | undefined,
  platform: HostPlatform,
): Effect.Effect<DataRootState> => {
  if (dataRoot === undefined) return Effect.succeed("unknown");
  return Effect.tryPromise({
    try: () => classifyDataRoot(dataRoot, platform),
    catch: (error) => error,
  }).pipe(Effect.catch(() => Effect.succeed<DataRootState>("unknown")));
};
