/**
 * Shared host write-safety verdict: whether an entry's write bits reach anyone besides its owner.
 * `@lando/paths` is the lowest Effect-free package; the group-write exemption rests on the
 * tri-state proof in `./private-group.ts`, which fails closed.
 *
 * Known limits (shared with every mode-bit check): POSIX ACLs can grant write invisibly, and on
 * idmapped mounts the gid in `stat` is a mapped id whose local membership proves nothing.
 */
import { Buffer } from "node:buffer";
import { readlinkSync as fsReadlinkSync } from "node:fs";
import { mkdir as fsMkdir, readlink as fsReadlink } from "node:fs/promises";
import { posix } from "node:path";

import { systemAccountDatabaseHost } from "./account-database.ts";
import { type PrivateGroupHost, privateGroupState } from "./private-group.ts";
import { quoteShellPath } from "./shell-quote.ts";

export const WRITE_ACCESS_REFUSAL_REASONS = [
  "world-writable",
  "shared-group-writable",
  "group-unproven",
] as const;
export type WriteAccessRefusalReason = (typeof WRITE_ACCESS_REFUSAL_REASONS)[number];

export type WriteAccessVerdict =
  | { readonly private: true }
  | { readonly private: false; readonly reason: WriteAccessRefusalReason };

/**
 * Whether nobody besides the candidate owners (and root, who needs no permission bit) can write
 * an entry with this `mode` and group. Group-write qualifies only through a candidate owner's
 * proven user-private group. `owners` lets a root-owned ancestor's group be proven private to
 * root or to the caller; sticky-directory callers apply their own exemption.
 */
export const writeAccessVerdict = (
  mode: number | bigint,
  owners: readonly number[],
  gid: number | bigint,
  host: PrivateGroupHost = systemAccountDatabaseHost,
): WriteAccessVerdict => {
  if (typeof mode === "number" && !Number.isInteger(mode))
    return { private: false, reason: "group-unproven" };
  const bits = Number(BigInt(mode) & 0o7777n);
  if ((bits & 0o002) !== 0) return { private: false, reason: "world-writable" };
  if ((bits & 0o020) === 0) return { private: true };
  const group = typeof gid === "bigint" ? (gid >= 0n && gid < 0xffffffffn ? Number(gid) : Number.NaN) : gid;
  let sawShared = false;
  for (const owner of owners) {
    const state = privateGroupState(owner, group, host);
    if (state === "private") return { private: true };
    if (state === "shared") sawShared = true;
  }
  return { private: false, reason: sawShared ? "shared-group-writable" : "group-unproven" };
};

export const PRIVATE_WRITE_REFUSAL_REASONS = [
  ...WRITE_ACCESS_REFUSAL_REASONS,
  "foreign-owner",
  "not-directory",
  "symlink",
  "unreadable",
  "insecure-mode",
] as const;
export type PrivateWriteRefusalReason = (typeof PRIVATE_WRITE_REFUSAL_REASONS)[number];
export type PrivateWriteEntryKind = "directory" | "file";

export interface PrivateWriteRefusal {
  readonly reason: PrivateWriteRefusalReason;
  readonly path: string;
  readonly mode?: number;
  readonly uid?: number;
  readonly gid?: number;
}

/** The stat shape the ancestry walker reads: plain `lstat` (number) or bigint `lstat`. */
export interface PrivateWriteStat {
  readonly mode: number | bigint;
  readonly uid: number | bigint;
  readonly gid: number | bigint;
  readonly isDirectory: () => boolean;
  readonly isSymbolicLink: () => boolean;
}

export type PrivateWriteLstat = (path: string) => PrivateWriteStat | Promise<PrivateWriteStat>;

export type PrivateWriteReadlink = (path: string) => string | Buffer | Promise<string | Buffer>;

export interface AncestryWriteOptions {
  /** The effective user's uid; each component must belong to root or this user. */
  readonly user: number;
  readonly lstat: PrivateWriteLstat;
  /** Reads a symlink component's target; defaults to raw host `readlink` bytes. */
  readonly readlink?: PrivateWriteReadlink;
  readonly host?: PrivateGroupHost;
}

export type PrivateWriteLstatSync = (path: string) => PrivateWriteStat;

export type PrivateWriteReadlinkSync = (path: string) => string | Buffer;

export interface AncestryWriteSyncOptions {
  /** The effective user's uid; each component must belong to root or this user. */
  readonly user: number;
  readonly lstat: PrivateWriteLstatSync;
  /** Reads a symlink component's target; defaults to raw host `readlinkSync` bytes. */
  readonly readlink?: PrivateWriteReadlinkSync;
  readonly host?: PrivateGroupHost;
}

const isErrnoCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

const MAX_SYMLINKS = 40;

const pathComponents = (path: string): string[] => path.split("/").filter((part) => part.length > 0);

const decodeLinkTarget = (target: string | Buffer): string | undefined => {
  if (typeof target === "string") return target;
  const text = target.toString("utf8");
  return Buffer.from(text, "utf8").equals(target) ? text : undefined;
};

const defaultReadlink = (path: string): Promise<Buffer> => fsReadlink(path, { encoding: "buffer" });

const defaultReadlinkSync = (path: string): Buffer => fsReadlinkSync(path, { encoding: "buffer" });

const defaultMkdir = (path: string, mode: number): Promise<void> =>
  fsMkdir(path, { mode }).then(() => undefined);

export const PRIVATE_WRITE_WALK_STATUSES = ["complete", "absent", "refused"] as const;
export type PrivateWriteWalkStatus = (typeof PRIVATE_WRITE_WALK_STATUSES)[number];

export interface PrivateWriteWalkComplete {
  readonly status: Extract<PrivateWriteWalkStatus, "complete">;
  /** Fully resolved physical directory path. */
  readonly path: string;
}

export interface PrivateWriteWalkAbsent {
  readonly status: Extract<PrivateWriteWalkStatus, "absent">;
  /** Physical prefix of the last proven existing directory. */
  readonly path: string;
  /** Remaining unresolved components, starting with the missing one. */
  readonly remaining: readonly string[];
}

export interface PrivateWriteWalkRefused {
  readonly status: Extract<PrivateWriteWalkStatus, "refused">;
  readonly refusal: PrivateWriteRefusal;
}

export type PrivateWriteWalkResult =
  | PrivateWriteWalkComplete
  | PrivateWriteWalkAbsent
  | PrivateWriteWalkRefused;

export interface EnsurePrivateDirectoryChainOptions extends AncestryWriteOptions {
  /** Explicit permission bits used when this call creates a missing directory. */
  readonly mode: number;
  /** Exact `mode & 0o777` required for the final directory, e.g. `0o700`. */
  readonly finalMode?: number;
  /** Non-recursive directory creation; defaults to host `mkdir(path, { mode })`. */
  readonly mkdir?: (path: string, mode: number) => Promise<void> | void;
  /** Test seam invoked after the walk and before each missing component is created. */
  readonly beforeMkdir?: (path: string, mode: number) => Promise<void> | void;
}

/** Absolute spelling: relative paths join the current directory without normalizing `.` or `..`. */
export const freezePrivateWritePath = (path: string): string =>
  posix.isAbsolute(path) ? path : `${process.cwd()}/${path}`;

const isProcPath = (path: string): boolean => path === "/proc" || path.startsWith("/proc/");

const directoryRefusalFor = (
  path: string,
  stat: PrivateWriteStat,
  user: number,
  host: PrivateGroupHost,
): PrivateWriteRefusal | undefined => {
  const mode = Number(stat.mode) & 0o7777;
  const uid = Number(stat.uid);
  const gid = Number(stat.gid);
  if (uid !== 0 && uid !== user) return { reason: "foreign-owner", path, mode, uid, gid };
  if ((mode & 0o1000) !== 0) return undefined;
  const verdict = writeAccessVerdict(stat.mode, [uid, user], stat.gid, host);
  return verdict.private ? undefined : { reason: verdict.reason, path, mode, uid, gid };
};

type WalkerFsRequest =
  | { readonly kind: "lstat"; readonly path: string }
  | { readonly kind: "readlink"; readonly path: string };

type WalkerFsResponse =
  | { readonly ok: true; readonly value: PrivateWriteStat | string | Buffer }
  | { readonly ok: false; readonly error: unknown };

/**
 * Single mental model for the POSIX ancestry proof. Drivers supply the two filesystem requests
 * (`lstat` and symlink `readlink`) either synchronously or asynchronously; the walk itself only
 * yields those requests, so both entry points share every semantic decision.
 */
function* walkAncestryCore(
  start: string,
  user: number,
  host: PrivateGroupHost,
): Generator<WalkerFsRequest, PrivateWriteWalkResult, WalkerFsResponse> {
  let physical = "/";
  let refusal: PrivateWriteRefusal | undefined;
  let symlinks = 0;
  const queue = pathComponents(start);
  const refused = (current: PrivateWriteRefusal): PrivateWriteWalkRefused => ({
    status: "refused",
    refusal: current,
  });

  const rootOutcome = yield { kind: "lstat", path: physical };
  if (!rootOutcome.ok) {
    if (isErrnoCode(rootOutcome.error, "ENOENT")) {
      return { status: "absent", path: "/", remaining: pathComponents(start) };
    }
    return refused({ reason: "unreadable", path: physical });
  }
  const rootStat = rootOutcome.value as PrivateWriteStat;
  if (!rootStat.isDirectory())
    return refused({
      reason: "not-directory",
      path: physical,
      mode: Number(rootStat.mode) & 0o7777,
      uid: Number(rootStat.uid),
      gid: Number(rootStat.gid),
    });
  refusal = directoryRefusalFor(physical, rootStat, user, host);

  while (queue.length > 0) {
    const component = queue.shift();
    if (component === undefined || component === ".") continue;
    if (component === "..") {
      physical = posix.dirname(physical);
      continue;
    }
    const path = posix.join(physical, component);
    if (isProcPath(path)) return refused({ reason: "symlink", path });
    const outcome = yield { kind: "lstat", path };
    if (!outcome.ok) {
      if (isErrnoCode(outcome.error, "ENOENT")) {
        if (refusal !== undefined) return refused(refusal);
        return { status: "absent", path: physical, remaining: [component, ...queue] };
      }
      return refused({ reason: "unreadable", path });
    }
    const stat = outcome.value as PrivateWriteStat;
    const mode = Number(stat.mode) & 0o7777;
    const uid = Number(stat.uid);
    const gid = Number(stat.gid);
    if (stat.isSymbolicLink()) {
      // A link's own mode is always 0777, so a refusal names only the link and its owner.
      const foreign = uid !== 0 && uid !== user;
      if (foreign) refusal = { reason: "foreign-owner", path, uid, gid };
      if (symlinks >= MAX_SYMLINKS) {
        if (!foreign) refusal = { reason: "symlink", path, uid, gid };
        return refused(refusal ?? { reason: "symlink", path, uid, gid });
      }
      symlinks += 1;
      const linkOutcome = yield { kind: "readlink", path };
      if (!linkOutcome.ok) {
        if (!foreign) refusal = { reason: "symlink", path, uid, gid };
        return refused(refusal ?? { reason: "symlink", path, uid, gid });
      }
      const target = decodeLinkTarget(linkOutcome.value as string | Buffer);
      if (target === undefined) return refused({ reason: "symlink", path, uid, gid });
      if (target.startsWith("/")) physical = "/";
      queue.unshift(...pathComponents(target));
      continue;
    }
    if (!stat.isDirectory()) return refused({ reason: "not-directory", path, mode, uid, gid });
    const directory = directoryRefusalFor(path, stat, user, host);
    if (directory !== undefined) refusal = directory;
    physical = path;
  }
  return refusal === undefined ? { status: "complete", path: physical } : refused(refusal);
}

const driveWalkAsync = async (
  start: string,
  user: number,
  lstat: PrivateWriteLstat,
  readlink: PrivateWriteReadlink,
  host: PrivateGroupHost,
): Promise<PrivateWriteWalkResult> => {
  const iterator = walkAncestryCore(start, user, host);
  let step = iterator.next();
  while (!step.done) {
    const request = step.value;
    let response: WalkerFsResponse;
    try {
      response = {
        ok: true,
        value: request.kind === "lstat" ? await lstat(request.path) : await readlink(request.path),
      };
    } catch (error) {
      response = { ok: false, error };
    }
    step = iterator.next(response);
  }
  return step.value;
};

const driveWalkSync = (
  start: string,
  user: number,
  lstat: PrivateWriteLstatSync,
  readlink: PrivateWriteReadlinkSync,
  host: PrivateGroupHost,
): PrivateWriteWalkResult => {
  const iterator = walkAncestryCore(start, user, host);
  let step = iterator.next();
  while (!step.done) {
    const request = step.value;
    let response: WalkerFsResponse;
    try {
      response = {
        ok: true,
        value: request.kind === "lstat" ? lstat(request.path) : readlink(request.path),
      };
    } catch (error) {
      response = { ok: false, error };
    }
    step = iterator.next(response);
  }
  return step.value;
};

const checkFinalDirectoryMode = async (
  path: string,
  finalMode: number,
  lstat: PrivateWriteLstat,
): Promise<PrivateWriteRefusal | undefined> => {
  let stat: PrivateWriteStat;
  try {
    stat = await lstat(path);
  } catch {
    return { reason: "unreadable", path };
  }
  const mode = Number(stat.mode) & 0o7777;
  const uid = Number(stat.uid);
  const gid = Number(stat.gid);
  if (stat.isSymbolicLink()) return { reason: "symlink", path, uid, gid };
  if (!stat.isDirectory()) return { reason: "not-directory", path, mode, uid, gid };
  if ((mode & 0o777) !== finalMode) return { reason: "insecure-mode", path, mode, uid, gid };
  return undefined;
};

/**
 * Walks the path top-down as the kernel resolves it (POSIX), freezing a relative path against cwd
 * without normalizing `.` or `..`. Directories must belong to root or `user` and be write-private
 * unless sticky; symlinks must belong to root or `user`, decode as UTF-8, and resolve against the
 * physical directory holding the link (absolute targets restart at `/`). Non-directories and
 * resolution into `/proc` are refused; a missing component stops as `absent` with the physical
 * prefix and remaining components, and other stat errors refuse as `unreadable`. The deepest
 * refusal along the walk wins; symlink hops are bounded at 40. Windows callers skip this and rely
 * on owner-only ACLs.
 */
export const walkPrivateAncestry = async (
  path: string,
  { user, lstat, readlink = defaultReadlink, host = systemAccountDatabaseHost }: AncestryWriteOptions,
): Promise<PrivateWriteWalkResult> =>
  driveWalkAsync(freezePrivateWritePath(path), user, lstat, readlink, host);

/** Synchronous driver of the same walker, for synchronous host probes. */
export const walkPrivateAncestrySync = (
  path: string,
  { user, lstat, readlink = defaultReadlinkSync, host = systemAccountDatabaseHost }: AncestryWriteSyncOptions,
): PrivateWriteWalkResult => driveWalkSync(freezePrivateWritePath(path), user, lstat, readlink, host);

/** Boolean-style refusal view of {@link walkPrivateAncestry}. */
export const ancestryWriteRefusal = async (
  start: string,
  options: AncestryWriteOptions,
): Promise<PrivateWriteRefusal | undefined> => {
  const result = await walkPrivateAncestry(start, options);
  return result.status === "refused" ? result.refusal : undefined;
};

/** Synchronous driver of the same refusal view, for synchronous host probes. */
export const ancestryWriteRefusalSync = (
  start: string,
  options: AncestryWriteSyncOptions,
): PrivateWriteRefusal | undefined => {
  const result = walkPrivateAncestrySync(start, options);
  return result.status === "refused" ? result.refusal : undefined;
};

/**
 * Creates any missing directory components of `path` one at a time under the verified physical
 * parent, verifying each created entry or `EEXIST` winner (real directory owned by `user` and
 * write-private) before descending and re-proving the full frozen path at the end. Existing
 * components are checked by the walker; `finalMode` additionally requires exact permission bits
 * on the final directory. Returns the frozen absolute spelling, or a structured refusal.
 */
export const ensurePrivateDirectoryChain = async (
  path: string,
  options: EnsurePrivateDirectoryChainOptions,
): Promise<string | PrivateWriteRefusal> => {
  const {
    user,
    lstat,
    readlink = defaultReadlink,
    host = systemAccountDatabaseHost,
    mode,
    finalMode,
    mkdir = defaultMkdir,
    beforeMkdir,
  } = options;
  const frozen = freezePrivateWritePath(path);
  let result = await walkPrivateAncestry(frozen, { user, lstat, readlink, host });
  while (true) {
    if (result.status === "refused") return result.refusal;
    if (result.status === "complete") {
      if (finalMode !== undefined) {
        const finalRefusal = await checkFinalDirectoryMode(result.path, finalMode, lstat);
        if (finalRefusal !== undefined) return finalRefusal;
      }
      return frozen;
    }
    const missing = result.remaining[0];
    if (missing === undefined) return { reason: "unreadable", path: frozen };
    const target = posix.join(result.path, missing);
    const isFinal = result.remaining.slice(1).every((part) => part === ".");
    const createMode = isFinal && finalMode !== undefined ? finalMode : mode;
    await beforeMkdir?.(target, createMode);
    try {
      await mkdir(target, createMode);
    } catch (error) {
      if (!isErrnoCode(error, "EEXIST")) throw error;
    }
    const stat: PrivateWriteStat = await lstat(target);
    const actualMode = Number(stat.mode) & 0o7777;
    const uid = Number(stat.uid);
    const gid = Number(stat.gid);
    if (stat.isSymbolicLink()) return { reason: "symlink", path: target, uid, gid };
    if (!stat.isDirectory()) return { reason: "not-directory", path: target, mode: actualMode, uid, gid };
    if (uid !== user) return { reason: "foreign-owner", path: target, mode: actualMode, uid, gid };
    const verdict = writeAccessVerdict(stat.mode, [uid, user], stat.gid, host);
    if (!verdict.private) return { reason: verdict.reason, path: target, mode: actualMode, uid, gid };
    result = await walkPrivateAncestry(frozen, { user, lstat, readlink, host });
  }
};

/** POSIX permission bits from a stat mode (`& 0o7777`). */
export const permissionBits = (mode: number | bigint): number => Number(mode) & 0o7777;

/** Formats POSIX permission bits as a four-digit octal string for doctor and warning context, e.g. `0775`. */
export const formatPermissionMode = (mode: number | bigint): string =>
  permissionBits(mode).toString(8).padStart(4, "0");

/** Whether a path has no control characters, so it can be displayed and quoted in a command. */
export const displayablePath = (path: string): boolean => {
  if (path.length === 0) return false;
  for (const char of path) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
};

/**
 * The human fix for one refusal, in one place for every caller. When the path is displayable
 * the remedy quotes it and includes the copyable command; a path with control characters gets
 * advice without a command (callers redact the path before showing it).
 */
export const privateWriteRemedy = ({
  reason,
  path,
  kind = "directory",
}: Pick<PrivateWriteRefusal, "reason" | "path"> & { readonly kind?: PrivateWriteEntryKind }): string => {
  const quoted = displayablePath(path) ? quoteShellPath(path) : undefined;
  const entry = kind === "file" ? "file" : "directory";
  const replacement = kind === "file" ? "a regular file" : "a real directory";
  switch (reason) {
    case "world-writable":
      return quoted === undefined
        ? `Remove other-write permission from the reported ${entry}.`
        : `Make ${quoted} not writable by others with \`chmod o-w ${quoted}\`.`;
    case "shared-group-writable":
      return quoted === undefined
        ? `Remove group-write permission from the reported ${entry}, or move it to a group only your account uses.`
        : `Make ${quoted} not writable by its group with \`chmod g-w ${quoted}\`.`;
    case "group-unproven":
      return quoted === undefined
        ? `Lando could not prove the group can be trusted to write the reported ${entry}; remove group-write permission from it.`
        : `Lando could not prove the group on ${quoted} is private to its owner; make it not writable by its group with \`chmod g-w ${quoted}\`.`;
    // Never suggest chown here: the entry may be another user's on purpose (a shared parent).
    case "foreign-owner":
      return quoted === undefined
        ? `The reported ${entry} belongs to another user, who could replace it. Keep Lando's paths below ones owned by you or root.`
        : `${quoted} belongs to another user, who could replace it. Keep Lando's paths below ones owned by you or root.`;
    case "not-directory":
      return kind === "file"
        ? quoted === undefined
          ? "The reported path is not a regular file; replace it with a regular file."
          : `Replace ${quoted} with a regular file; it is not a regular file.`
        : quoted === undefined
          ? "The reported path is not a directory; replace it with a directory."
          : `Replace ${quoted} with a directory; it is not a directory.`;
    case "symlink":
      return quoted === undefined
        ? `The reported path is a symlink; replace it with ${replacement}.`
        : `Replace ${quoted} with ${replacement}; Lando will not follow a symlink there.`;
    case "unreadable":
      return quoted === undefined
        ? `Lando could not read the reported ${entry}, so it cannot check its permissions.`
        : `Make ${quoted} readable by your user so Lando can check its permissions.`;
    case "insecure-mode":
      return quoted === undefined
        ? `Restrict the reported ${entry} to owner-only permissions.`
        : `Make ${quoted} owner-only with \`chmod ${kind === "file" ? "600" : "700"} ${quoted}\`.`;
    default:
      return reason satisfies never;
  }
};
