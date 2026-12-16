import { type BigIntStats, constants } from "node:fs";

const PROC_FD = "/proc/self/fd";
const PROC_SUPER_MAGIC = 0x9fa0;
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_NOCTTY, O_DIRECTORY } = constants;

export const procFdPath = (fd: number): string => `${PROC_FD}/${fd}`;
export const LINUX_O_PATH = 0x200000;

export const sameInode = (
  a: Pick<BigIntStats, "dev" | "ino">,
  b: Pick<BigIntStats, "dev" | "ino">,
): boolean => a.dev === b.dev && a.ino === b.ino;

export const supportsProcFd = (host: {
  readonly platform: string;
  readonly statfsSync: (path: string) => { readonly type: number };
  readonly openSync: (path: string, flags: number) => number;
  readonly fstatSync: (fd: number) => BigIntStats;
  readonly closeSync: (fd: number) => void;
}): boolean => {
  if (host.platform !== "linux") return false;
  const flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY | O_DIRECTORY;
  try {
    if (host.statfsSync(PROC_FD).type !== PROC_SUPER_MAGIC) return false;
    const fd = host.openSync(PROC_FD, flags);
    try {
      // A child lookup must pass through the magic descriptor link.
      const throughProc = host.openSync(`${procFdPath(fd)}/.`, flags);
      try {
        return sameInode(host.fstatSync(fd), host.fstatSync(throughProc));
      } finally {
        host.closeSync(throughProc);
      }
    } finally {
      host.closeSync(fd);
    }
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
};
