import { classifyRootlessportOrigin, commLooksLikeRootlessport } from "./leftover-proxy-ports-linux.ts";
import { systemdServiceFromCgroup } from "./occupied-port-warning.ts";
import {
  COMM_SCAN_BUDGET_MS,
  type ListenTarget,
  type ProcWalk,
  listenInodesFor,
  pastDeadline,
  socketInodeOf,
  systemProcWalk,
} from "./proc-walk.ts";

export type PortHolder = {
  readonly comm: string;
  readonly pid: number;
  readonly cmdline?: string;
};

const cmdlineFrom = (raw: string | undefined): string | undefined => {
  if (raw === undefined || raw.length === 0) return undefined;
  const cmdline = raw.replaceAll("\0", " ");
  return cmdline.length === 0 ? undefined : cmdline;
};

const holderForSocketInodes = async (
  inodes: ReadonlySet<string>,
  walk: ProcWalk,
  budgetMs: number,
): Promise<PortHolder | undefined> => {
  const deadline = (walk.now ?? Date.now)() + budgetMs;
  const pids = await walk.names("/proc");
  if (pids === undefined) return undefined;

  for (const pid of pids) {
    if (pastDeadline(walk, deadline)) return undefined;
    if (!/^\d+$/u.test(pid)) continue;
    const fds = await walk.names(`/proc/${pid}/fd`);
    if (fds === undefined) continue;
    for (const fd of fds) {
      if (pastDeadline(walk, deadline)) return undefined;
      const inode = socketInodeOf(await walk.link(`/proc/${pid}/fd/${fd}`));
      if (inode === undefined || !inodes.has(inode)) continue;
      const comm = await walk.text(`/proc/${pid}/comm`);
      if (comm === undefined) continue;
      const holder: PortHolder = { comm: comm.trim(), pid: Number(pid) };
      const cmdline = cmdlineFrom(await walk.text(`/proc/${pid}/cmdline`));
      return cmdline === undefined ? holder : { ...holder, cmdline };
    }
  }
  return undefined;
};

/** The process holding a listening socket that would refuse a bind to `target`. */
export const identifyAnyPortHolder = async (
  target: ListenTarget,
  walk: ProcWalk = systemProcWalk,
  budgetMs: number = COMM_SCAN_BUDGET_MS,
): Promise<PortHolder | undefined> => {
  const inodes = await listenInodesFor(walk, target);
  return inodes.size === 0 ? undefined : holderForSocketInodes(inodes, walk, budgetMs);
};

export type PreferredHostPortHolderKind = "leftover-rootlessport" | "other-data-root-router";

/** Classifies a rootlessport-shaped holder by whether its executable is this root's runtime bin. */
export const classifyPreferredHostHolderKind = (
  holder: { readonly comm: string; readonly exe?: string },
  runtimeBinDir: string | undefined,
): PreferredHostPortHolderKind | undefined => {
  if (!commLooksLikeRootlessport(holder.comm)) return undefined;
  return classifyRootlessportOrigin(holder.exe, runtimeBinDir) === "other-data-root"
    ? "other-data-root-router"
    : "leftover-rootlessport";
};

export const systemdUnitForPid = async (
  pid: number,
  walk: ProcWalk = systemProcWalk,
): Promise<string | undefined> => {
  const cgroup = await walk.text(`/proc/${pid}/cgroup`);
  if (cgroup === undefined) return undefined;
  return systemdServiceFromCgroup(cgroup);
};
