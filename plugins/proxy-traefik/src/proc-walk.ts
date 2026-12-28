import { readdir, readlink } from "node:fs/promises";
import { isIP } from "node:net";

export const TCP_LISTEN = "0A";
/** Stay inside probeBudgetMs (min(5000, section/3) ≈ 3.3s) even with two leftover ports. */
export const COMM_SCAN_BUDGET_MS = 800;

/** An address a socket binds to, in canonical text; a v4-mapped IPv6 address is its IPv4 address. */
type HostAddress = { readonly family: 4 | 6; readonly text: string };

/** The host address and port a bind attempt targets. */
export type ListenTarget = { readonly address: string; readonly port: number };

const IPV4_ANY = "0.0.0.0";
const IPV6_ANY = "::";
const V4_MAPPED = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u;

const dottedFromGroups = (high: number, low: number): string =>
  [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");

const parseHostAddress = (value: string): HostAddress | undefined => {
  switch (isIP(value)) {
    case 4:
      return { family: 4, text: value };
    case 6: {
      const text = new URL(`http://[${value}]`).hostname.slice(1, -1);
      const [, high, low] = V4_MAPPED.exec(text) ?? [];
      return high === undefined || low === undefined
        ? { family: 6, text }
        : { family: 4, text: dottedFromGroups(Number.parseInt(high, 16), Number.parseInt(low, 16)) };
    }
    default:
      return undefined;
  }
};

/** `/proc/net/tcp*` prints each 32-bit address word in host byte order; Lando's Linux hosts are little-endian. */
const wordBytes = (hex: string): ReadonlyArray<number> =>
  [6, 4, 2, 0].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));

const procHostAddress = (hex: string): HostAddress | undefined => {
  if (!/^(?:[0-9A-Fa-f]{8}){1,4}$/u.test(hex)) return undefined;
  if (hex.length === 8) return parseHostAddress(wordBytes(hex).join("."));
  if (hex.length !== 32) return undefined;
  const bytes = [0, 8, 16, 24].flatMap((offset) => wordBytes(hex.slice(offset, offset + 8)));
  const groups = [0, 2, 4, 6, 8, 10, 12, 14].map((index) =>
    (((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0)).toString(16),
  );
  return parseHostAddress(groups.join(":"));
};

const isWildcard = (address: HostAddress): boolean =>
  address.text === (address.family === 4 ? IPV4_ANY : IPV6_ANY);

/**
 * Linux refuses a bind when a listener on the same port holds the same address, or when either side
 * is a wildcard of the other's family. `::` is treated as dual-stack (the `bindv6only=0` default), so
 * it conflicts with IPv4 binds too.
 */
const bindsConflict = (attempt: HostAddress, listener: HostAddress): boolean => {
  if (attempt.text === IPV6_ANY || listener.text === IPV6_ANY) return true;
  if (attempt.family !== listener.family) return false;
  return attempt.text === listener.text || isWildcard(attempt) || isWildcard(listener);
};

/**
 * Index conflicting listeners by inode so one process walk can identify several ports.
 * A target address that is not an IP literal conflicts with nothing Lando can prove.
 */
export const listenPortsByInode = async (
  walk: ProcWalk,
  address: string,
  ports: readonly number[],
): Promise<ReadonlyMap<string, number>> => {
  const attempt = parseHostAddress(address);
  const inodes = new Map<string, number>();
  if (attempt === undefined || ports.length === 0) return inodes;
  const expected = new Map(ports.map((port) => [port.toString(16).toUpperCase().padStart(4, "0"), port]));
  const tables = await Promise.all([walk.text("/proc/net/tcp"), walk.text("/proc/net/tcp6")]);
  for (const line of tables.flatMap((table) => table?.split(/\r?\n/u) ?? [])) {
    const fields = line.trim().split(/\s+/u);
    const local = fields[1];
    const state = fields[3];
    const inode = fields[9];
    if (local === undefined || state !== TCP_LISTEN || inode === undefined || inode === "0") continue;
    const colon = local.lastIndexOf(":");
    if (colon < 0) continue;
    const port = expected.get(local.slice(colon + 1).toUpperCase());
    if (port === undefined) continue;
    const listener = procHostAddress(local.slice(0, colon));
    if (listener !== undefined && bindsConflict(attempt, listener)) inodes.set(inode, port);
  }
  return inodes;
};

export interface ProcWalk {
  readonly names: (path: string) => Promise<ReadonlyArray<string> | undefined>;
  readonly text: (path: string) => Promise<string | undefined>;
  readonly link: (path: string) => Promise<string | undefined>;
  readonly now?: () => number;
}

const optionalText = async (path: string): Promise<string | undefined> => {
  try {
    return await Bun.file(path).text();
  } catch (error) {
    if (error instanceof Error) return undefined;
    throw error;
  }
};

const optionalNames = async (path: string): Promise<ReadonlyArray<string> | undefined> => {
  try {
    return await readdir(path);
  } catch (error) {
    if (error instanceof Error) return undefined;
    throw error;
  }
};

const optionalLink = async (path: string): Promise<string | undefined> => {
  try {
    return await readlink(path);
  } catch (error) {
    if (error instanceof Error) return undefined;
    throw error;
  }
};

export const systemProcWalk: ProcWalk = {
  names: optionalNames,
  text: optionalText,
  link: optionalLink,
};

/** The inode of a `/proc/<pid>/fd/<n>` link to a socket. */
export const socketInodeOf = (link: string | undefined): string | undefined =>
  link?.startsWith("socket:[") === true && link.endsWith("]") ? link.slice("socket:[".length, -1) : undefined;

export const pastDeadline = (walk: ProcWalk, deadline: number): boolean =>
  (walk.now ?? Date.now)() >= deadline;

/** Listening sockets in both TCP tables that would refuse a bind to `target`. */
export const listenInodesFor = async (walk: ProcWalk, target: ListenTarget): Promise<ReadonlySet<string>> =>
  new Set((await listenPortsByInode(walk, target.address, [target.port])).keys());
