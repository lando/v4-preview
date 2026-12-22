import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { chmod, readlink as fsReadlink, lstat, mkdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import type { PrivateGroupHost } from "@lando/paths/private-group";
import {
  type PrivateWriteLstatSync,
  type PrivateWriteReadlinkSync,
  type PrivateWriteRefusal,
  type PrivateWriteRefusalReason,
  type PrivateWriteStat,
  ancestryWriteRefusal,
  ancestryWriteRefusalSync,
  formatPermissionMode,
  privateWriteRemedy,
  writeAccessVerdict,
} from "@lando/paths/private-write";
import { isErrnoCode } from "@lando/sdk/errors";
import { Effect, Result } from "effect";

import { privateRuntimeDirName } from "./managed-invocation.ts";

export interface ManagedRuntimeDirStat {
  readonly isDirectory: boolean;
  /** Present on lstat results; absent/false on stat (follows links). */
  readonly isSymbolicLink?: boolean;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
}

export type RuntimeBaseRejectionReason = PrivateWriteRefusalReason | "missing";

/** One rejected runtime directory base candidate: `/run/user/<uid>` or `XDG_RUNTIME_DIR`. */
export type RuntimeBaseRejection = {
  readonly path: string;
  readonly reason: RuntimeBaseRejectionReason;
  /** Four-digit octal permission bits (e.g. `0775`) when the candidate was statted. */
  readonly mode?: string;
};

/** The managed private runtime dir resolution: the selected base and every rejected candidate. */
export interface ManagedRuntimeBaseResolution {
  readonly privateRuntimeDir: string | undefined;
  readonly base: string | undefined;
  readonly rejected: ReadonlyArray<RuntimeBaseRejection>;
}

export interface ManagedRuntimeDirFsSeam {
  readonly realpath: (path: string) => Effect.Effect<string, unknown>;
  /** Follows symlinks (base runtime dir candidates). */
  readonly stat: (path: string) => Effect.Effect<ManagedRuntimeDirStat, unknown>;
  /**
   * Does not follow symlinks (private dir identity checks and configured-spelling ancestry).
   * Optional for resolve-only seams; preparation falls back to the default host lstat.
   */
  readonly lstat?: (path: string) => Effect.Effect<ManagedRuntimeDirStat, unknown>;
  /** Reads a symlink target during configured-spelling ancestry proof. */
  readonly readlink?: (path: string) => Effect.Effect<string, unknown>;
  readonly mkdir: (
    path: string,
    options: { readonly recursive: boolean; readonly mode: number },
  ) => Effect.Effect<void, unknown>;
  readonly chmod: (path: string, mode: number) => Effect.Effect<void, unknown>;
}

export interface ManagedRuntimeDirSeams {
  readonly fs?: ManagedRuntimeDirFsSeam;
  readonly getuid?: () => number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly providerId?: string;
  /** Account database used to prove a group-writable base's group is the user's own private group. */
  readonly accountHost?: PrivateGroupHost;
}

export const defaultGetuid = (): number | undefined => process.getuid?.();

const toRuntimeDirStat = (info: {
  isDirectory: () => boolean;
  isSymbolicLink: () => boolean;
  uid: number;
  gid: number;
  mode: number;
}): ManagedRuntimeDirStat => ({
  isDirectory: info.isDirectory(),
  isSymbolicLink: info.isSymbolicLink(),
  uid: info.uid,
  gid: info.gid,
  mode: info.mode,
});

export const defaultManagedRuntimeDirFsSeam = {
  realpath: (path) =>
    Effect.tryPromise({
      try: () => realpath(path),
      catch: (cause) => cause,
    }),
  stat: (path) =>
    Effect.tryPromise({
      try: async () => toRuntimeDirStat(await stat(path)),
      catch: (cause) => cause,
    }),
  lstat: (path) =>
    Effect.tryPromise({
      try: async () => toRuntimeDirStat(await lstat(path)),
      catch: (cause) => cause,
    }),
  readlink: (path) =>
    Effect.tryPromise({
      try: () => fsReadlink(path),
      catch: (cause) => cause,
    }),
  mkdir: (path, options) =>
    Effect.tryPromise({
      try: () => mkdir(path, options),
      catch: (cause) => cause,
    }),
  chmod: (path, mode) =>
    Effect.tryPromise({
      try: () => chmod(path, mode),
      catch: (cause) => cause,
    }),
} satisfies ManagedRuntimeDirFsSeam;

/** Rootless preflight has a synchronous probe contract; service builders never use this seam. */
export const synchronousManagedRuntimeDirFsSeam: ManagedRuntimeDirFsSeam = {
  ...defaultManagedRuntimeDirFsSeam,
  realpath: (path) => Effect.try({ try: () => realpathSync.native(path), catch: (cause) => cause }),
  stat: (path) =>
    Effect.try({
      try: () => toRuntimeDirStat(statSync(path)),
      catch: (cause) => cause,
    }),
  lstat: (path) =>
    Effect.try({
      try: () => toRuntimeDirStat(lstatSync(path)),
      catch: (cause) => cause,
    }),
  readlink: (path) => Effect.try({ try: () => readlinkSync(path), catch: (cause) => cause }),
};

/**
 * Refuse a base that is not a directory, belongs to another user, or grants write to another
 * account (world, shared group, or unproven group). Read/search bits are allowed; sticky does not
 * exempt world-write because another account could squat the predictable private dir name.
 */
const runtimeBaseRejection = (
  info: ManagedRuntimeDirStat,
  uid: number,
  accountHost: PrivateGroupHost | undefined,
): { readonly reason: RuntimeBaseRejectionReason; readonly mode: string } | undefined => {
  const mode = formatPermissionMode(info.mode);
  if (!info.isDirectory) return { reason: "not-directory", mode };
  if (info.uid !== uid) return { reason: "foreign-owner", mode };
  const verdict = writeAccessVerdict(info.mode, [uid], info.gid, accountHost);
  return verdict.private ? undefined : { reason: verdict.reason, mode };
};

const errnoToReason = (error: unknown): RuntimeBaseRejectionReason =>
  isErrnoCode(error, "ENOENT") ? "missing" : isErrnoCode(error, "ENOTDIR") ? "not-directory" : "unreadable";

const rejectionFromRefusal = (refusal: PrivateWriteRefusal): RuntimeBaseRejection => ({
  path: refusal.path,
  reason: refusal.reason,
  ...(refusal.mode === undefined ? {} : { mode: formatPermissionMode(refusal.mode) }),
});

const privateWriteStatOf = (info: ManagedRuntimeDirStat): PrivateWriteStat => ({
  mode: info.mode,
  uid: info.uid,
  gid: info.gid,
  isDirectory: () => info.isDirectory,
  isSymbolicLink: () => info.isSymbolicLink === true,
});

const seamLstatSync = (fsSeam: ManagedRuntimeDirFsSeam): PrivateWriteLstatSync => {
  const read =
    fsSeam.lstat ??
    ((path: string) => fsSeam.stat(path).pipe(Effect.map((info) => ({ ...info, isSymbolicLink: false }))));
  return (path) => {
    const outcome = Effect.runSync(Effect.result(read(path)));
    if (Result.isFailure(outcome)) throw outcome.failure;
    return privateWriteStatOf(outcome.success);
  };
};

const seamReadlinkSync = (fsSeam: ManagedRuntimeDirFsSeam): PrivateWriteReadlinkSync => {
  if (fsSeam.readlink !== undefined) {
    const read = fsSeam.readlink;
    return (path) => {
      const outcome = Effect.runSync(Effect.result(read(path)));
      if (Result.isFailure(outcome)) throw outcome.failure;
      return outcome.success;
    };
  }
  return (path) => {
    const outcome = Effect.runSync(Effect.result(fsSeam.realpath(path)));
    if (Result.isFailure(outcome)) throw outcome.failure;
    if (outcome.success === path) throw new Error("Symlink target is the link itself.");
    return outcome.success;
  };
};

const configuredAncestryRefusal = (
  candidate: string,
  fsSeam: ManagedRuntimeDirFsSeam,
  uid: number,
  accountHost: PrivateGroupHost | undefined,
): Effect.Effect<PrivateWriteRefusal | undefined> => {
  if (fsSeam !== defaultManagedRuntimeDirFsSeam) {
    const lstatSync = seamLstatSync(fsSeam);
    const readlinkSync = seamReadlinkSync(fsSeam);
    return Effect.sync(() =>
      ancestryWriteRefusalSync(candidate, {
        user: uid,
        lstat: lstatSync,
        readlink: readlinkSync,
        ...(accountHost === undefined ? {} : { host: accountHost }),
      }),
    );
  }
  return Effect.tryPromise({
    try: () =>
      ancestryWriteRefusal(candidate, {
        user: uid,
        lstat: (path) => lstat(path),
        ...(accountHost === undefined ? {} : { host: accountHost }),
      }),
    catch: (cause) => cause,
  }).pipe(Effect.catch(() => Effect.succeed<PrivateWriteRefusal>({ reason: "unreadable", path: candidate })));
};

/**
 * Prove the configured candidate spelling (including symlink hops), then resolve its canonical
 * physical spelling and apply the base predicate. Returns either the canonical base or a rejection
 * naming the refusing component (an unsafe ancestor keeps its own path and mode).
 */
const inspectRuntimeBase = (
  candidate: string,
  fsSeam: ManagedRuntimeDirFsSeam,
  uid: number,
  accountHost: PrivateGroupHost | undefined,
): Effect.Effect<
  | { readonly canonicalBase: string; readonly rejection?: undefined }
  | { readonly canonicalBase?: undefined; readonly rejection: RuntimeBaseRejection }
> =>
  Effect.gen(function* () {
    const ancestry = yield* configuredAncestryRefusal(candidate, fsSeam, uid, accountHost);
    if (ancestry !== undefined) return { rejection: rejectionFromRefusal(ancestry) };
    const real = yield* Effect.result(fsSeam.realpath(candidate));
    if (Result.isFailure(real)) {
      return { rejection: { path: candidate, reason: errnoToReason(real.failure) } };
    }
    const canonical = real.success;
    const outcome = yield* Effect.result(fsSeam.stat(canonical));
    if (Result.isFailure(outcome)) {
      return { rejection: { path: candidate, reason: errnoToReason(outcome.failure) } };
    }
    const rejection = runtimeBaseRejection(outcome.success, uid, accountHost);
    return rejection === undefined
      ? { canonicalBase: canonical }
      : { rejection: { path: canonical, ...rejection } };
  });

const inspectSelectedBase = (
  base: string,
  fsSeam: ManagedRuntimeDirFsSeam,
  uid: number,
  accountHost: PrivateGroupHost | undefined,
): Effect.Effect<RuntimeBaseRejection | undefined> =>
  Effect.gen(function* () {
    const ancestry = yield* configuredAncestryRefusal(base, fsSeam, uid, accountHost);
    if (ancestry !== undefined) return rejectionFromRefusal(ancestry);
    const outcome = yield* Effect.result(fsSeam.stat(base));
    if (Result.isFailure(outcome)) {
      return { path: base, reason: errnoToReason(outcome.failure) };
    }
    const rejection = runtimeBaseRejection(outcome.success, uid, accountHost);
    return rejection === undefined ? undefined : { path: base, ...rejection };
  });

/** Revalidate one selected base with the same proof and predicate the resolver uses. */
export const managedRuntimeBaseRejection = (
  base: string,
  seams: ManagedRuntimeDirSeams = {},
): Effect.Effect<RuntimeBaseRejection | undefined> =>
  Effect.gen(function* () {
    const uid = (seams.getuid ?? defaultGetuid)();
    if (uid === undefined) return { path: base, reason: "unreadable" };
    return yield* inspectSelectedBase(
      base,
      seams.fs ?? defaultManagedRuntimeDirFsSeam,
      uid,
      seams.accountHost,
    );
  });

/**
 * Canonicalize `runtimeDir` so the hash key stays identical before and after the directory is
 * created under a symlinked ancestor. Stops climbing on non-ENOENT failures or dangling symlinks.
 */
export const canonicalizeRuntimeDir = Effect.fnUntraced(function* (
  runtimeDir: string,
  fsSeam: ManagedRuntimeDirFsSeam,
): Effect.fn.Return<string> {
  const direct = yield* Effect.result(fsSeam.realpath(runtimeDir));
  if (Result.isSuccess(direct)) return direct.success;

  const absolute = resolve(runtimeDir);
  if (!isErrnoCode(direct.failure, "ENOENT")) return absolute;

  const missingSegments: string[] = [];
  let current = absolute;
  while (true) {
    if (fsSeam.lstat !== undefined) {
      const probed = yield* Effect.result(fsSeam.lstat(current));
      if (Result.isSuccess(probed) || !isErrnoCode(probed.failure, "ENOENT")) return absolute;
    }
    const parent = dirname(current);
    if (parent === current) return absolute;
    missingSegments.push(basename(current));
    current = parent;

    const parentReal = yield* Effect.result(fsSeam.realpath(current));
    if (Result.isSuccess(parentReal)) return join(parentReal.success, ...missingSegments.reverse());
    if (!isErrnoCode(parentReal.failure, "ENOENT")) return absolute;
  }
});

/**
 * Resolve the private runtime dir base without creating anything. `/run/user/<uid>` is preferred,
 * then `XDG_RUNTIME_DIR`; each rejected candidate keeps its reason. The configured candidate
 * spelling is proven (including symlink hops and its full physical ancestry), then its `realpath`
 * becomes the canonical base used everywhere and the child is `${canonicalBase}/lando-<hash>` by
 * string concatenation. The base must be a directory owned by the user whose write access is
 * private per `writeAccessVerdict`; the private dir inside it is always exact owner-only 0700.
 */
export const resolveManagedRuntimeBase = Effect.fnUntraced(function* (
  runtimeDir: string,
  seams: ManagedRuntimeDirSeams = {},
): Effect.fn.Return<ManagedRuntimeBaseResolution> {
  const fsSeam = seams.fs ?? defaultManagedRuntimeDirFsSeam;
  const getuid = seams.getuid ?? defaultGetuid;
  const env = seams.env ?? process.env;
  const uid = getuid();
  if (uid === undefined) return { privateRuntimeDir: undefined, base: undefined, rejected: [] };

  const canonical = yield* canonicalizeRuntimeDir(runtimeDir, fsSeam);

  const rejected: RuntimeBaseRejection[] = [];
  const candidates = [`/run/user/${uid}`, env.XDG_RUNTIME_DIR];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    const inspected = yield* inspectRuntimeBase(candidate, fsSeam, uid, seams.accountHost);
    if (inspected.canonicalBase !== undefined) {
      const canonicalBase = inspected.canonicalBase;
      const child = privateRuntimeDirName(canonical);
      return {
        privateRuntimeDir: canonicalBase === "/" ? `/${child}` : `${canonicalBase}/${child}`,
        base: canonicalBase,
        rejected,
      };
    }
    rejected.push(inspected.rejection);
  }
  return { privateRuntimeDir: undefined, base: undefined, rejected };
});

export const RUNTIME_DIR_FALLBACK_REMEDIATION =
  "Ensure /run/user/$(id -u) exists, is owned by your user, and has mode 0700 (owner-only, or group-write through a group only your user can use), or export XDG_RUNTIME_DIR to a directory with the same properties.";

const runtimeBaseRemedy = (rejection: RuntimeBaseRejection): string => {
  const { reason, path } = rejection;
  if (reason === "missing") return `Create or restore ${JSON.stringify(path)} as a directory you own.`;
  return privateWriteRemedy({ reason, path });
};

/**
 * The human fix for every rejected runtime base candidate, in one place for every surface that
 * reports the xdg-runtime-dir prerequisite. `privateWriteRemedy` names the exact directory and
 * command; the mode-0700 wording is only a fallback when there is no candidate detail.
 */
export const managedRuntimeBaseRemediation = (rejected: ReadonlyArray<RuntimeBaseRejection>): string => {
  if (rejected.length === 0) return RUNTIME_DIR_FALLBACK_REMEDIATION;
  return `${rejected.map(runtimeBaseRemedy).join(" ")} You can also set \`XDG_RUNTIME_DIR\` to a different directory you own with private write access.`;
};
