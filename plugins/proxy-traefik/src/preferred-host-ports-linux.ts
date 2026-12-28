import { classifyRootlessportOrigin, commLooksLikeRootlessport } from "./leftover-proxy-ports-linux.ts";
import { systemdServiceFromCgroup } from "./occupied-port-warning.ts";
import {
  COMM_SCAN_BUDGET_MS,
  type ListenTarget,
  type ProcWalk,
  listenPortsByInode,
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

/** First visible listener per port, sharing one deadline and one walk of the process table. */
export const identifyPortHolders = async (
  address: string,
  ports: readonly number[],
  walk: ProcWalk,
  budgetMs: number = COMM_SCAN_BUDGET_MS,
): Promise<ReadonlyMap<number, PortHolder>> => {
  const holders = new Map<number, PortHolder>();
  const inodes = await listenPortsByInode(walk, address, ports);
  if (inodes.size === 0) return holders;
  const listening = new Set(inodes.values());
  const deadline = (walk.now ?? Date.now)() + budgetMs;
  const pids = await walk.names("/proc");
  if (pids === undefined) return holders;

  for (const pid of pids) {
    if (pastDeadline(walk, deadline)) return holders;
    if (!/^\d+$/u.test(pid)) continue;
    const fds = await walk.names(`/proc/${pid}/fd`);
    if (fds === undefined) continue;
    for (const fd of fds) {
      if (pastDeadline(walk, deadline)) return holders;
      const inode = socketInodeOf(await walk.link(`/proc/${pid}/fd/${fd}`));
      const port = inode === undefined ? undefined : inodes.get(inode);
      if (port === undefined || holders.has(port)) continue;
      const comm = await walk.text(`/proc/${pid}/comm`);
      if (comm === undefined) continue;
      const cmdline = cmdlineFrom(await walk.text(`/proc/${pid}/cmdline`));
      holders.set(port, {
        comm: comm.trim(),
        pid: Number(pid),
        ...(cmdline === undefined ? {} : { cmdline }),
      });
      if (holders.size === listening.size) return holders;
    }
  }
  return holders;
};

/** The process holding a listening socket that would refuse a bind to `target`. */
export const identifyAnyPortHolder = async (
  target: ListenTarget,
  walk: ProcWalk = systemProcWalk,
  budgetMs: number = COMM_SCAN_BUDGET_MS,
): Promise<PortHolder | undefined> =>
  (await identifyPortHolders(target.address, [target.port], walk, budgetMs)).get(target.port);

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
