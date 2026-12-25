import { readFile, readlink, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

import {
  formatPermissionMode,
  permissionBits,
  privateWriteRemedy,
  writeAccessVerdict,
} from "@lando/paths/private-write";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError, isErrnoCode } from "@lando/sdk/errors";
import { Effect, Result } from "effect";

import { managedLaunchStatePath, privateRuntimeDirName } from "./managed-invocation.ts";
import {
  type ManagedRuntimeDirSeams,
  type ManagedRuntimeDirStat,
  RUNTIME_DIR_FALLBACK_REMEDIATION,
  type RuntimeBaseRejection,
  canonicalizeRuntimeDir,
  defaultGetuid,
  defaultManagedRuntimeDirFsSeam,
  managedRuntimeBaseRejection,
  managedRuntimeBaseRemediation,
  resolveManagedRuntimeBase,
} from "./managed-runtime-base.ts";

const OWNER_ONLY_MODE = 0o700;
const PAUSE_PID_RELATIVE = join("libpod", "tmp", "pause.pid");
const NS_HANDLES_RELATIVE = join("libpod", "tmp", "ns_handles");

/**
 * A carried runtime dir resolution for preparation. An explicitly absent `privateRuntimeDir`
 * fails with its carried `rejected` candidates; it never resolves a base again.
 */
export type ManagedRuntimeDirPreparation = {
  readonly privateRuntimeDir: string | undefined;
  readonly rejected?: ReadonlyArray<RuntimeBaseRejection>;
};

type PrivateDirRejectionReason =
  | "symlink"
  | "not-directory"
  | "foreign-owner"
  | "not-owner-only"
  | "prepare-failed";

type PrivateDirRejection = {
  readonly path: string;
  readonly reason: PrivateDirRejectionReason;
  /** Four-digit octal permission bits (e.g. `0700`) when the entry was statted. */
  readonly mode?: string;
};

export interface ManagedPauseFsSeam {
  readonly readFile: (path: string) => Effect.Effect<string, unknown>;
  readonly unlink: (path: string) => Effect.Effect<void, unknown>;
  readonly readlink: (path: string) => Effect.Effect<string, unknown>;
}

export interface ManagedPauseProcessSeam {
  readonly isAlive: (pid: number) => Effect.Effect<boolean>;
  readonly kill: (pid: number, signal: NodeJS.Signals) => Effect.Effect<void, unknown>;
}

export interface ManagedPauseSeams {
  readonly fs?: ManagedPauseFsSeam;
  readonly process?: ManagedPauseProcessSeam;
  readonly getuid?: () => number | undefined;
}

const defaultManagedPauseFsSeam: ManagedPauseFsSeam = {
  readFile: (path) =>
    Effect.tryPromise({
      try: () => readFile(path, "utf8"),
      catch: (cause) => cause,
    }),
  unlink: (path) =>
    Effect.tryPromise({
      try: () => rm(path, { force: true, recursive: true }),
      catch: (cause) => cause,
    }),
  readlink: (path) =>
    Effect.tryPromise({
      try: () => readlink(path),
      catch: (cause) => cause,
    }),
};

const defaultManagedPauseProcessSeam: ManagedPauseProcessSeam = {
  isAlive: (pid) =>
    Effect.sync(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }),
  kill: (pid, signal) =>
    Effect.try({
      try: () => {
        process.kill(pid, signal);
      },
      catch: (cause) => cause,
    }),
};

/** The private dir itself is always Lando's own exact owner-only 0700 directory. */
const privateDirectoryRejection = (
  info: ManagedRuntimeDirStat,
  uid: number,
  path: string,
): PrivateDirRejection | undefined => {
  if (info.isSymbolicLink === true) return { path, reason: "symlink" };
  const mode = formatPermissionMode(info.mode);
  if (!info.isDirectory) return { path, reason: "not-directory", mode };
  if (info.uid !== uid) return { path, reason: "foreign-owner", mode };
  return undefined;
};

const privateDirectoryModeRejection = (
  info: ManagedRuntimeDirStat,
  uid: number,
  path: string,
): PrivateDirRejection | undefined => {
  const rejection = privateDirectoryRejection(info, uid, path);
  if (rejection !== undefined) return rejection;
  const mode = permissionBits(info.mode);
  return mode === OWNER_ONLY_MODE
    ? undefined
    : { path, reason: "not-owner-only", mode: formatPermissionMode(mode) };
};

/** The resolved private runtime dir path, without its rejection details. */
export const resolveManagedRuntimeDir = Effect.fnUntraced(function* (
  runtimeDir: string,
  seams: ManagedRuntimeDirSeams = {},
): Effect.fn.Return<string | undefined> {
  return (yield* resolveManagedRuntimeBase(runtimeDir, seams)).privateRuntimeDir;
});

const recordedXdgRuntimeDir = (launchState: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(launchState);
    if (typeof parsed !== "object" || parsed === null || !("env" in parsed)) return undefined;
    const env = parsed.env;
    if (typeof env !== "object" || env === null || !("XDG_RUNTIME_DIR" in env)) return undefined;
    return typeof env.XDG_RUNTIME_DIR === "string" ? env.XDG_RUNTIME_DIR : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/**
 * The resolution a teardown operation uses: the launch-recorded private dir when its name matches
 * this runtime dir, otherwise the single fallback base resolution. Teardown carries this value
 * through protection, preparation, and cleanup; it is never resolved again mid-operation.
 */
export type ManagedRuntimeTeardownResolution =
  | {
      readonly source: "recorded";
      readonly privateRuntimeDir: string;
      readonly rejected: ReadonlyArray<RuntimeBaseRejection>;
    }
  | {
      readonly source: "resolved";
      readonly privateRuntimeDir: string | undefined;
      readonly base: string | undefined;
      readonly rejected: ReadonlyArray<RuntimeBaseRejection>;
    };

type TeardownSeams = ManagedRuntimeDirSeams & {
  readonly readFile?: (path: string) => Effect.Effect<string, unknown>;
};

type RecordedPrivateDirLookup =
  | { readonly kind: "absent" }
  | { readonly kind: "recorded"; readonly path: string }
  | { readonly kind: "unreadable"; readonly path: string; readonly cause: unknown };

const inspectRecordedPrivateRuntimeDir = (
  runtimeDir: string,
  seams: TeardownSeams,
): Effect.Effect<RecordedPrivateDirLookup> =>
  Effect.gen(function* () {
    const fsSeam = seams.fs ?? defaultManagedRuntimeDirFsSeam;
    const lstatPath = fsSeam.lstat ?? defaultManagedRuntimeDirFsSeam.lstat;
    const read = seams.readFile ?? defaultManagedPauseFsSeam.readFile;
    const launchState = yield* read(managedLaunchStatePath(join(runtimeDir, "run", "podman.pid"))).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    const recorded = launchState === undefined ? undefined : recordedXdgRuntimeDir(launchState);
    if (recorded === undefined || !isAbsolute(recorded)) return { kind: "absent" };
    const canonical = yield* canonicalizeRuntimeDir(runtimeDir, fsSeam);
    if (basename(recorded) !== privateRuntimeDirName(canonical)) return { kind: "absent" };
    const lstatOutcome = yield* Effect.result(lstatPath(recorded));
    if (Result.isSuccess(lstatOutcome)) return { kind: "recorded", path: recorded };
    // Only confirmed absence may fall back to a fresh resolution; an unreadable recorded dir
    // (EACCES, EIO, ...) fails closed instead of silently targeting another dir.
    if (isErrnoCode(lstatOutcome.failure, "ENOENT") || isErrnoCode(lstatOutcome.failure, "ENOTDIR")) {
      return { kind: "absent" };
    }
    return { kind: "unreadable", path: recorded, cause: lstatOutcome.failure };
  });

/**
 * Resolve the teardown target once: the launch-recorded dir only while its lstat confirms it
 * exists, otherwise one fallback resolution. An unreadable recorded dir fails closed. Protection,
 * preparation, and cleanup all use this selected dir.
 */
export const resolveManagedRuntimeTeardown = (
  runtimeDir: string,
  seams: TeardownSeams = {},
): Effect.Effect<ManagedRuntimeTeardownResolution, ProviderUnavailableError> =>
  Effect.gen(function* () {
    const recorded = yield* inspectRecordedPrivateRuntimeDir(runtimeDir, seams);
    if (recorded.kind === "unreadable") {
      return yield* Effect.fail(
        privateRuntimeDirUnavailable(
          seams.providerId ?? "lando",
          { privateDir: { path: recorded.path, reason: "prepare-failed" } },
          recorded.cause,
        ),
      );
    }
    if (recorded.kind === "recorded") {
      return { source: "recorded", privateRuntimeDir: recorded.path, rejected: [] };
    }
    const fallback = yield* resolveManagedRuntimeBase(runtimeDir, seams);
    return { source: "resolved", ...fallback };
  });

/**
 * The recorded-or-fallback path for pause-only teardown (provider shutdown), which has no error
 * channel. An unreadable recorded dir keeps targeting that recorded path instead of selecting
 * another one; callers that protect, prepare, or remove files use resolveManagedRuntimeTeardown
 * and fail closed with ProviderUnavailableError.
 */
export const managedRuntimeDirForTeardown = (
  runtimeDir: string,
  seams: TeardownSeams = {},
): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    const recorded = yield* inspectRecordedPrivateRuntimeDir(runtimeDir, seams);
    if (recorded.kind === "recorded" || recorded.kind === "unreadable") return recorded.path;
    const fallback = yield* resolveManagedRuntimeBase(runtimeDir, seams);
    return fallback.privateRuntimeDir;
  });

const privateDirRemedy = (rejection: PrivateDirRejection): string => {
  const { reason, path } = rejection;
  switch (reason) {
    case "not-owner-only":
      return `Lando will not adopt ${JSON.stringify(path)} as its private runtime directory because it is not exact owner-only mode 0700; remove it so Lando can recreate it.`;
    case "prepare-failed":
      return `Lando could not prepare ${JSON.stringify(path)} as an owner-only private runtime directory; check its parent directory and permissions.`;
    case "symlink":
    case "not-directory":
    case "foreign-owner":
      return privateWriteRemedy({ reason, path });
    default:
      return reason satisfies never;
  }
};

const privateRuntimeDirUnavailable = (
  providerId: string,
  options: {
    readonly candidates?: ReadonlyArray<RuntimeBaseRejection>;
    readonly privateDir?: PrivateDirRejection;
  } = {},
  cause?: unknown,
): ProviderUnavailableError => {
  const candidates = options.candidates ?? [];
  const privateDir = options.privateDir;
  const parts = [
    ...(candidates.length > 0 ? [managedRuntimeBaseRemediation(candidates)] : []),
    ...(privateDir === undefined ? [] : [privateDirRemedy(privateDir)]),
  ];
  const remediation = `${parts.length === 0 ? RUNTIME_DIR_FALLBACK_REMEDIATION : parts.join(" ")} Then rerun \`lando setup\` or the command you were running.`;
  return new ProviderUnavailableError({
    providerId,
    operation: "setup",
    message:
      privateDir === undefined
        ? "Rootless Podman requires a private runtime directory base for your session."
        : "Rootless Podman could not prepare its private runtime directory.",
    remediation,
    details: {
      prerequisite: "xdg-runtime-dir",
      candidates,
      ...(privateDir === undefined ? {} : { privateDir }),
    },
    ...(cause === undefined ? {} : { cause }),
  });
};

/** Fail closed when the selected private dir's base no longer passes the resolver predicate. */
export const assertManagedRuntimeBaseUsable = (
  privateRuntimeDir: string,
  seams: ManagedRuntimeDirSeams = {},
): Effect.Effect<void, ProviderUnavailableError> =>
  managedRuntimeBaseRejection(dirname(privateRuntimeDir), seams).pipe(
    Effect.flatMap((rejection) =>
      rejection === undefined
        ? Effect.void
        : Effect.fail(privateRuntimeDirUnavailable(seams.providerId ?? "lando", { candidates: [rejection] })),
    ),
  );

/**
 * Create (0700) and verify the private runtime dir under a usable base.
 * Fails closed with the rootless xdg-runtime-dir prerequisite shape when no base exists.
 *
 * The base may be group/other readable; the private dir itself is always exact owner-only
 * 0700 and is verified after chmod. Never chmods a foreign-owned path or follows a
 * private-dir symlink: owner and non-symlink checks run via lstat before chmod.
 */
export const prepareManagedRuntimeDir = (
  runtimeDir: string,
  seams: ManagedRuntimeDirSeams = {},
  resolved?: ManagedRuntimeDirPreparation,
): Effect.Effect<string, ProviderUnavailableError> =>
  Effect.gen(function* () {
    const providerId = seams.providerId ?? "lando";
    const fsSeam = seams.fs ?? defaultManagedRuntimeDirFsSeam;
    const lstatPath = fsSeam.lstat ?? defaultManagedRuntimeDirFsSeam.lstat;
    const getuid = seams.getuid ?? defaultGetuid;
    const uid = getuid();
    if (uid === undefined) {
      return yield* Effect.fail(privateRuntimeDirUnavailable(providerId));
    }

    const resolution: ManagedRuntimeDirPreparation =
      resolved === undefined ? yield* resolveManagedRuntimeBase(runtimeDir, seams) : resolved;
    const rejected = resolution.rejected ?? [];
    const privateDir = resolution.privateRuntimeDir;
    if (privateDir === undefined) {
      return yield* Effect.fail(privateRuntimeDirUnavailable(providerId, { candidates: rejected }));
    }
    const childUnavailable = (privateDirRejection: PrivateDirRejection, cause?: unknown) =>
      privateRuntimeDirUnavailable(
        providerId,
        { candidates: rejected, privateDir: privateDirRejection },
        cause,
      );

    // A carried resolution can carry a stale base verdict: revalidate the selected base before
    // touching the private dir, and never fall through to another candidate.
    yield* assertManagedRuntimeBaseUsable(privateDir, seams);

    const existing = yield* lstatPath(privateDir).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (existing !== undefined) {
      const rejection = privateDirectoryRejection(existing, uid, privateDir);
      if (rejection !== undefined) return yield* Effect.fail(childUnavailable(rejection));
      // An existing child others could write may already contain planted entries: refuse it
      // outright instead of chmod-adopting. Read-only group/other bits are still tightened below.
      const writable = writeAccessVerdict(existing.mode, [], existing.gid);
      if (!writable.private) {
        return yield* Effect.fail(
          childUnavailable({
            path: privateDir,
            reason: "not-owner-only",
            mode: formatPermissionMode(existing.mode),
          }),
        );
      }
    } else {
      yield* fsSeam
        .mkdir(privateDir, { recursive: true, mode: OWNER_ONLY_MODE })
        .pipe(
          mapFailures((cause) => childUnavailable({ path: privateDir, reason: "prepare-failed" }, cause)),
        );
      const created = yield* lstatPath(privateDir).pipe(
        mapFailures((cause) => childUnavailable({ path: privateDir, reason: "prepare-failed" }, cause)),
      );
      const rejection = privateDirectoryRejection(created, uid, privateDir);
      if (rejection !== undefined) return yield* Effect.fail(childUnavailable(rejection));
    }

    yield* fsSeam
      .chmod(privateDir, OWNER_ONLY_MODE)
      .pipe(mapFailures((cause) => childUnavailable({ path: privateDir, reason: "prepare-failed" }, cause)));

    const info = yield* lstatPath(privateDir).pipe(
      mapFailures((cause) => childUnavailable({ path: privateDir, reason: "prepare-failed" }, cause)),
    );
    const modeRejection = privateDirectoryModeRejection(info, uid, privateDir);
    if (modeRejection !== undefined) return yield* Effect.fail(childUnavailable(modeRejection));
    return privateDir;
  });

export interface PreparedManagedRuntimeTeardown {
  /** The resolution used for preparation: the recorded dir, or the single fallback resolution. */
  readonly resolution: ManagedRuntimeTeardownResolution;
  readonly privateRuntimeDir: string;
}

/**
 * Prepare the private dir selected for teardown (uninstall, cleanup). The carried resolution is
 * never changed: if the selected dir vanished in between, this prepares that same path after the
 * base check, or fails closed. It never switches to another candidate.
 */
export const prepareManagedRuntimeTeardown = (
  runtimeDir: string,
  seams: TeardownSeams = {},
  teardown?: ManagedRuntimeTeardownResolution,
): Effect.Effect<PreparedManagedRuntimeTeardown, ProviderUnavailableError> =>
  Effect.gen(function* () {
    const selected = teardown ?? (yield* resolveManagedRuntimeTeardown(runtimeDir, seams));
    const privateRuntimeDir = yield* prepareManagedRuntimeDir(runtimeDir, seams, {
      privateRuntimeDir: selected.privateRuntimeDir,
      rejected: selected.rejected,
    });
    return { resolution: selected, privateRuntimeDir };
  });

export const prepareLaunchedManagedRuntimeDir = (
  runtimeDir: string,
  seams: TeardownSeams = {},
  teardown?: ManagedRuntimeTeardownResolution,
): Effect.Effect<string, ProviderUnavailableError> =>
  prepareManagedRuntimeTeardown(runtimeDir, seams, teardown).pipe(
    Effect.map((prepared) => prepared.privateRuntimeDir),
  );

const parsePausePid = (raw: string): number | undefined => {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const pid = Number(trimmed);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
};

const parseProcStatusUid = (status: string): number | undefined => {
  const match = status.match(/^Uid:\s+(\d+)/mu);
  if (match?.[1] === undefined) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : undefined;
};

/**
 * Terminate the rootless pause process owned by this private runtime dir only.
 * Fail-safe: skips kill when the pid is missing, dead, wrong uid, or shares our user ns.
 * Identity uses `/proc/<pid>/status` Uid (real uid), not `/proc/<pid>` stat.
 */
export const terminateManagedPause = (
  privateRuntimeDir: string,
  seams: ManagedPauseSeams = {},
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const fsSeam = seams.fs ?? defaultManagedPauseFsSeam;
    const processSeam = seams.process ?? defaultManagedPauseProcessSeam;
    const getuid = seams.getuid ?? defaultGetuid;
    const uid = getuid();
    if (uid === undefined) return false;

    const pausePidPath = join(privateRuntimeDir, PAUSE_PID_RELATIVE);
    const nsHandlesPath = join(privateRuntimeDir, NS_HANDLES_RELATIVE);

    const rawPid = yield* fsSeam
      .readFile(pausePidPath)
      .pipe(Effect.catch((cause) => Effect.succeed(isErrnoCode(cause, "ENOENT") ? undefined : null)));
    if (rawPid === null) return false;
    if (rawPid === undefined) {
      yield* fsSeam.unlink(nsHandlesPath).pipe(Effect.catch(() => Effect.void));
      return true;
    }

    const pid = parsePausePid(rawPid);
    if (pid === undefined) {
      yield* fsSeam.unlink(pausePidPath).pipe(Effect.catch(() => Effect.void));
      yield* fsSeam.unlink(nsHandlesPath).pipe(Effect.catch(() => Effect.void));
      return false;
    }

    const alive = yield* processSeam.isAlive(pid);
    if (!alive) {
      yield* fsSeam.unlink(pausePidPath).pipe(Effect.catch(() => Effect.void));
      yield* fsSeam.unlink(nsHandlesPath).pipe(Effect.catch(() => Effect.void));
      return true;
    }

    const status = yield* fsSeam
      .readFile(`/proc/${pid}/status`)
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (status === undefined) return false;
    const processUid = parseProcStatusUid(status);
    if (processUid === undefined || processUid !== uid) return false;

    const ourNs = yield* fsSeam
      .readlink("/proc/self/ns/user")
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
    const theirNs = yield* fsSeam
      .readlink(`/proc/${pid}/ns/user`)
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
    // Only kill a pause that lives in a different user namespace (rootless pause).
    // Same ns means the pid was reused by a process in our namespace, so leave it.
    if (ourNs === undefined || theirNs === undefined || ourNs === theirNs) return false;

    // Podman's pause keeps the environment of the process that created it. Requiring this private dir
    // there rejects another data root's or system Podman's pause that reused a stale pid.
    const environ = yield* fsSeam
      .readFile(`/proc/${pid}/environ`)
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
    const variables = environ?.split("\0") ?? [];
    if (
      !variables.includes("_PODMAN_PAUSE=1") ||
      !variables.includes(`XDG_RUNTIME_DIR=${privateRuntimeDir}`)
    ) {
      return false;
    }

    const signaled = yield* processSeam.kill(pid, "SIGKILL").pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!signaled) return false;
    yield* fsSeam.unlink(pausePidPath).pipe(Effect.catch(() => Effect.void));
    yield* fsSeam.unlink(nsHandlesPath).pipe(Effect.catch(() => Effect.void));
    return true;
  });
