import { realpath } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { isPathWithin, runtimeLayoutPaths } from "@lando/paths";
import type { HostPlatform } from "@lando/sdk/schema";

import {
  COMM_SCAN_BUDGET_MS,
  type ProcWalk,
  listenInodesFor,
  pastDeadline,
  socketInodeOf,
  systemProcWalk,
} from "./proc-walk.ts";

export type { ProcWalk } from "./proc-walk.ts";

const DELETED_EXE_SUFFIX = " (deleted)";
const LOOPBACK_ADDRESS = "127.0.0.1";

type LoopbackHolder = {
  readonly comm: string;
  readonly pid: number;
  readonly exe?: string;
};

type RootlessportOrigin = "this-runtime" | "other-data-root" | "unknown";

export const commLooksLikeRootlessport = (comm: string): boolean => /rootlessport|rootlessp\b/iu.test(comm);

export const normalizeProcExe = (raw: string): string => {
  const stripped = raw.endsWith(DELETED_EXE_SUFFIX) ? raw.slice(0, -DELETED_EXE_SUFFIX.length) : raw;
  return stripped.trim();
};

const normalizeLexical = (path: string): string => path.replaceAll("\\", "/").replace(/\/+$/u, "");

/** Resolves this data root's runtime bin directory through symlinks when it exists. */
export const resolveRuntimeBinDir = async (
  userDataRoot: string | undefined,
  platform: HostPlatform,
): Promise<string | undefined> => {
  if (userDataRoot === undefined) return undefined;
  const bin = runtimeLayoutPaths(userDataRoot, platform).runtimeBinDir;
  try {
    return await realpath(bin);
  } catch {
    return bin;
  }
};

export const runtimeBinDirOfExe = (exe: string): string | undefined => {
  const normalized = normalizeLexical(normalizeProcExe(exe));
  if (normalized.length === 0) return undefined;
  const marker = "/runtime/bin/";
  const indexed = normalized.lastIndexOf(marker);
  if (indexed >= 0) return normalized.slice(0, indexed + "/runtime/bin".length);
  return undefined;
};

const underDir = (dir: string, candidate: string): boolean => {
  const root = normalizeLexical(resolvePath(dir));
  const path = normalizeLexical(resolvePath(candidate));
  return isPathWithin(root, path);
};

export const runtimeDataRootOf = (
  ownerBin: string,
  thisBin: string | undefined,
  currentRoot: string | undefined,
): string | undefined => {
  const normalized = normalizeLexical(ownerBin);
  const normalizedThis = thisBin === undefined ? undefined : normalizeLexical(thisBin);
  if (normalizedThis !== undefined && normalized === normalizedThis) return currentRoot;
  const suffix = "/runtime/bin";
  if (!normalized.endsWith(suffix)) return undefined;
  const root = normalized.slice(0, -suffix.length);
  return root.length === 0 ? undefined : root;
};

export const classifyRootlessportOrigin = (
  exe: string | undefined,
  thisRuntimeBinDir: string | undefined,
): RootlessportOrigin => {
  if (exe === undefined) return "unknown";
  const normalizedExe = normalizeProcExe(exe);
  if (normalizedExe.length === 0) return "unknown";

  if (thisRuntimeBinDir !== undefined && thisRuntimeBinDir.length > 0) {
    if (underDir(thisRuntimeBinDir, normalizedExe)) return "this-runtime";
  }

  const ownerBin = runtimeBinDirOfExe(normalizedExe);
  if (ownerBin === undefined) return "unknown";

  return "other-data-root";
};

/**
 * Doctor leftover only needs to know whether a rootlessport-shaped process owns
 * the socket. Reading each process comm first and walking fds only for those
 * candidates stays inside the plugin probe budget; a full process-fd walk does
 * not. When a holder is found, also capture /proc/<pid>/exe so a live forwarder
 * from another data root is never labeled leftover.
 */
const holderForSocketInodes = async (
  inodes: ReadonlySet<string>,
  walk: ProcWalk = systemProcWalk,
  budgetMs: number = COMM_SCAN_BUDGET_MS,
): Promise<LoopbackHolder | undefined> => {
  const deadline = (walk.now ?? Date.now)() + budgetMs;
  const pids = await walk.names("/proc");
  if (pids === undefined) return undefined;

  for (const pid of pids) {
    if (pastDeadline(walk, deadline)) return undefined;
    if (!/^\d+$/u.test(pid)) continue;
    const comm = await walk.text(`/proc/${pid}/comm`);
    if (comm === undefined) continue;
    const trimmed = comm.trim();
    if (!commLooksLikeRootlessport(trimmed)) continue;
    const fds = await walk.names(`/proc/${pid}/fd`);
    if (fds === undefined) continue;
    for (const fd of fds) {
      if (pastDeadline(walk, deadline)) return undefined;
      const inode = socketInodeOf(await walk.link(`/proc/${pid}/fd/${fd}`));
      if (inode === undefined || !inodes.has(inode)) continue;
      const exeRaw = await walk.link(`/proc/${pid}/exe`);
      const holder: LoopbackHolder = { comm: trimmed, pid: Number(pid) };
      if (exeRaw === undefined || exeRaw.length === 0) return holder;
      return { ...holder, exe: normalizeProcExe(exeRaw) };
    }
  }
  return undefined;
};

/** The rootlessport-shaped process holding a listener that would refuse a bind to `127.0.0.1:<port>`. */
export const identifyLoopbackHolder = async (
  port: number,
  walk: ProcWalk = systemProcWalk,
  budgetMs: number = COMM_SCAN_BUDGET_MS,
): Promise<LoopbackHolder | undefined> => {
  const inodes = await listenInodesFor(walk, { address: LOOPBACK_ADDRESS, port });
  return inodes.size === 0 ? undefined : holderForSocketInodes(inodes, walk, budgetMs);
};
