import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { type GlobalConfigEnvironment, gitWorkTreeAt, readGlobalExcludesConfig } from "@lando/git/repository";
import { isPathWithin, resolveHostHome } from "@lando/paths";
import { hostPathIsAbsolute } from "@lando/paths/host-directory";
import {
  type PrivateWriteRefusal,
  ancestryWriteRefusal,
  ensurePrivateDirectoryChain,
  permissionBits,
  writeAccessVerdict,
} from "@lando/paths/private-write";
import { isErrnoCode } from "@lando/sdk/errors";
import { ProcessRunner } from "@lando/sdk/services";
import { AtomicCommitAborted, syncDirectory, writeFileAtomicScoped } from "@lando/state-store/atomic";
import { Effect, Option, Result } from "effect";
import {
  type GitIgnorePathSetting,
  GitIgnoreUnsafeError,
  type GitIgnoreUnsafeReason,
  type GitIgnoreWorkTreeKind,
  type GitIgnoreWriteOutcome,
} from "./git-global-ignore-refusal.ts";
import * as BunProcessRunner from "./process-runner.ts";

export interface GitIgnoreHost {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly userDataRoot: string;
}

export interface ExcludesProbeHost {
  readonly runner: ProcessRunner["Service"];
  readonly path: string;
  readonly systemRoot: string | undefined;
  readonly environment: GlobalConfigEnvironment;
}

/** Test seam for the shared private-directory chain; production callers omit it. */
export interface ExcludesDirectoryChainOps {
  readonly mkdir?: (path: string, mode: number) => Promise<void> | void;
  readonly beforeMkdir?: (path: string, mode: number) => Promise<void> | void;
}

const knownAbsolutePath = (path: string) => hostPathIsAbsolute(path) && !/[\0\r\n\ufffd]/u.test(path);
const unsafePathReason = (path: string): "relative-path" | "unsafe-path" | undefined => {
  if (!hostPathIsAbsolute(path)) return "relative-path";
  if (/[\0\r\n\ufffd]/u.test(path) || /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(path)) return "unsafe-path";
  return undefined;
};
const safePath = (path: string) => unsafePathReason(path) === undefined;

const pathRefusal = (path: string) => {
  const reason = unsafePathReason(path);
  return reason === undefined
    ? undefined
    : ({ status: "unsafe", reason, ...(path === "" ? {} : { path }) } as const);
};

export const inspectGitConfigEnvironment = (env: Readonly<Record<string, string | undefined>>) => {
  const home = resolveHostHome({ env });
  const path = (env.PATH ?? env.Path ?? "")
    .split(delimiter)
    .filter((dir) => safePath(dir))
    .join(delimiter);
  if ((!env.HOME && !env.USERPROFILE) || !path) return { status: "unavailable" } as const;
  const homeSetting: GitIgnorePathSetting = env.HOME !== undefined ? "HOME" : "USERPROFILE";
  const homeRefusal = pathRefusal(home);
  if (homeRefusal !== undefined) return { ...homeRefusal, pathSetting: homeSetting } as const;
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const configSetting: GitIgnorePathSetting = env.XDG_CONFIG_HOME ? "XDG_CONFIG_HOME" : homeSetting;
  const configRefusal = pathRefusal(config);
  if (configRefusal !== undefined) return { ...configRefusal, pathSetting: configSetting } as const;
  const global = env.GIT_CONFIG_GLOBAL;
  const globalRefusal = global === undefined ? undefined : pathRefusal(global);
  if (globalRefusal !== undefined) return { ...globalRefusal, pathSetting: "GIT_CONFIG_GLOBAL" } as const;
  const environment: GlobalConfigEnvironment = {
    PATH: path,
    HOME: home,
    XDG_CONFIG_HOME: config,
    ...(global === undefined ? {} : { GIT_CONFIG_GLOBAL: global }),
    ...(env.GIT_CONFIG_NOSYSTEM === "1" ? { GIT_CONFIG_NOSYSTEM: "1" } : {}),
    ...(env.SystemRoot ? { SystemRoot: env.SystemRoot } : {}),
  };
  return { status: "available", environment, home, config, configSetting } as const;
};

export const findExcludesFile = Effect.fnUntraced(function* (
  host: GitIgnoreHost,
  chain?: ExcludesDirectoryChainOps,
) {
  const { env } = host;
  const inspected = inspectGitConfigEnvironment(env);
  if (inspected.status === "unavailable") return inspected;
  if (inspected.status === "unsafe") return inspected;
  const { environment, home, config, configSetting } = inspected;
  const global = environment.GIT_CONFIG_GLOBAL;
  const runner =
    Option.getOrUndefined(yield* Effect.serviceOption(ProcessRunner)) ?? BunProcessRunner.service;
  const probe: ExcludesProbeHost = {
    runner,
    path: environment.PATH,
    systemRoot: env.SystemRoot,
    environment,
  };
  const discovery = yield* readGlobalExcludesConfig(runner, environment);
  let file: string;
  let origin: string | undefined;
  let origins: readonly string[];
  let fileSetting: GitIgnorePathSetting;
  switch (discovery.status) {
    case "unsafe":
      return { status: "unsafe", reason: "config-unsafe" } as const;
    case "unavailable":
      return { status: "unavailable" } as const;
    case "absent":
      file = join(config, "git", "ignore");
      origins = discovery.origins;
      fileSetting = configSetting;
      break;
    case "configured":
      ({ file, origin, origins } = discovery);
      fileSetting = "core.excludesFile";
      break;
    default:
      return discovery satisfies never;
  }
  // null means explicitly disabled; a missing discoveredPath means discovery failed.
  if (file === "")
    return {
      status: "unsafe",
      reason: "disabled",
      discoveredPath: null,
      pathSetting: "core.excludesFile",
    } as const;
  if (!knownAbsolutePath(file))
    return {
      status: "unsafe",
      reason: hostPathIsAbsolute(file) ? "unsafe-path" : "relative-path",
      path: file,
      pathSetting: fileSetting,
    } as const;
  // Preserve the raw path for purge: resolving ".." lexically can cross a symlink.
  if (!safePath(file))
    return {
      status: "unsafe",
      reason: "unsafe-path",
      path: file,
      discoveredPath: file,
      pathSetting: fileSetting,
    } as const;
  const discoveredPath = resolve(file);
  const base = [home, config].find((root) => isPathWithin(root, file));
  // A discovered path can warrant purge protection even when we must never edit it.
  if (!base)
    return {
      status: "unsafe",
      reason: "outside-home",
      path: discoveredPath,
      discoveredPath,
      targetFile: discoveredPath,
      probe,
    } as const;
  const knownConfigs =
    global === undefined ? [join(config, "git", "config"), join(home, ".gitconfig")] : [global];
  const presentKnownConfigs = yield* Effect.promise(async () => {
    const present: string[] = [];
    for (const candidate of knownConfigs) {
      if (origins.includes(candidate)) continue;
      try {
        await lstat(candidate);
        present.push(candidate);
      } catch (cause) {
        if (!isErrnoCode(cause, "ENOENT")) present.push(candidate);
      }
    }
    return present;
  });
  const allOrigins = [...origins, ...presentKnownConfigs];
  const protectedSources = [
    join(home, ".gitconfig"),
    join(config, "git", "config"),
    global,
    origin,
    ...allOrigins,
  ];
  if (
    resolve(base) === discoveredPath ||
    protectedSources.some((source) => source !== undefined && resolve(source) === discoveredPath)
  )
    return {
      status: "unsafe",
      reason: "protected-path",
      path: discoveredPath,
      discoveredPath,
    } as const;
  return {
    status: "editable",
    discoveredPath,
    target: {
      file: discoveredPath,
      base: resolve(base),
      origin,
      origins: allOrigins,
      probe,
      ...(chain === undefined ? {} : { chain }),
    },
    probe,
  } as const;
});

const MAX_EXCLUDES_BYTES = 1024 * 1024;
const EXCLUDES_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface ExcludesFileReadStats {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mode: number;
  isFile(): boolean;
}

export interface ExcludesFileReadHandle {
  stat(): Promise<ExcludesFileReadStats>;
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ readonly bytesRead: number }>;
  close(): Promise<void>;
}

export interface ExcludesFileReadOps {
  readonly realpath: (path: string) => Promise<string>;
  readonly lstat: (path: string) => Promise<ExcludesFileReadStats>;
  readonly open: (path: string, flags: number) => Promise<ExcludesFileReadHandle>;
  readonly ancestryRefusal: (directory: string) => Promise<PrivateWriteRefusal | undefined>;
}

const nodeExcludesFileReadOps: ExcludesFileReadOps = {
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
  open: (path, flags) => open(path, flags),
  ancestryRefusal: (directory) => {
    const user = process.geteuid?.();
    return process.platform === "win32" || user === undefined
      ? Promise.resolve(undefined)
      : ancestryWriteRefusal(directory, { user, lstat });
  },
};

type CappedExcludesRead =
  | { readonly status: "ok"; readonly bytes: Uint8Array; readonly mode: number }
  | { readonly status: "changed" | "not-regular-file" | "too-large" | "unreadable" };

/** Revalidate an opened handle against its pre-open identity and read it to EOF under the cap. */
const readCappedExcludesHandle = async (
  handle: ExcludesFileReadHandle,
  expected: ExcludesFileReadStats,
): Promise<CappedExcludesRead> => {
  try {
    const current = await handle.stat();
    if (!current.isFile()) return { status: "not-regular-file" };
    if (current.dev !== expected.dev || current.ino !== expected.ino) return { status: "changed" };
    if (current.size > MAX_EXCLUDES_BYTES) return { status: "too-large" };
    const buffer = new Uint8Array(MAX_EXCLUDES_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_EXCLUDES_BYTES) return { status: "too-large" };
    return { status: "ok", bytes: buffer.subarray(0, offset), mode: current.mode & 0o777 };
  } catch {
    return { status: "unreadable" };
  }
};

const decodeExcludesText = (bytes: Uint8Array): string | undefined => {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

interface Target {
  readonly base: string;
  readonly file: string;
  readonly origin: string | undefined;
  readonly origins: readonly string[];
  readonly probe: ExcludesProbeHost;
  readonly chain?: ExcludesDirectoryChainOps;
}

type ExcludesSnapshot = {
  readonly content: string;
  readonly mode: number | undefined;
};

const unsafeError = (
  reason: GitIgnoreUnsafeReason,
  path: string,
  details: {
    readonly mode?: number;
    readonly kind?: "directory" | "file";
    readonly configSource?: string;
    readonly pathSetting?: GitIgnorePathSetting;
    readonly workTreeKind?: GitIgnoreWorkTreeKind;
    readonly workTreeRelocatable?: boolean;
  } = {},
) =>
  new GitIgnoreUnsafeError({
    reason,
    path,
    ...(details.mode === undefined ? {} : { mode: details.mode }),
    ...(details.kind === undefined ? {} : { kind: details.kind }),
    ...(details.configSource === undefined ? {} : { configSource: details.configSource }),
    ...(details.pathSetting === undefined ? {} : { pathSetting: details.pathSetting }),
    ...(details.workTreeKind === undefined ? {} : { workTreeKind: details.workTreeKind }),
    ...(details.workTreeRelocatable === undefined
      ? {}
      : { workTreeRelocatable: details.workTreeRelocatable }),
  });

const existing = async (file: string, kind: "directory" | "file") => {
  try {
    return await lstat(file);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw unsafeError("unreadable", file, { kind });
  }
};

const nearestExistingPhysicalParent = async (path: string): Promise<string | undefined> => {
  let current = dirname(path);
  while (true) {
    try {
      const physical = await realpath(current);
      const info = await lstat(physical);
      return info.isDirectory() ? physical : undefined;
    } catch (cause) {
      if (!isErrnoCode(cause, "ENOENT") && !isErrnoCode(cause, "ENOTDIR")) return undefined;
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
};

const userAncestryRefusal = async (path: string, uid: number | undefined) =>
  process.platform === "win32" || uid === undefined
    ? undefined
    : ancestryWriteRefusal(dirname(path), { user: uid, lstat });

const proveAncestry = async (path: string, uid: number | undefined) => {
  const refusal = await userAncestryRefusal(path, uid);
  if (refusal === undefined) return;
  throw unsafeError(refusal.reason, refusal.path, {
    ...(refusal.mode === undefined ? {} : { mode: refusal.mode }),
    kind: "directory",
  });
};

/** Preserve the refusal of link components between the target and its owning home/config root. */
const refuseBaseLinks = async (base: string, file: string) => {
  for (let dir = dirname(file); isPathWithin(base, dir); dir = dirname(dir)) {
    const info = await existing(dir, "directory");
    if (info?.isSymbolicLink()) throw unsafeError("symlink", dir, { kind: "directory" });
    if (dir === base || dir === dirname(dir)) break;
  }
};

/** Every global config source that steers the write proves its file and full physical ancestry. */
const proveConfigSource = async (origin: string, uid: number | undefined, file: string) => {
  if (!hostPathIsAbsolute(origin)) throw unsafeError("unsafe-path", origin, { kind: "file" });
  const source = await realpath(origin).catch(() => {
    throw unsafeError("unreadable", origin, { kind: "file" });
  });
  if (source === file) throw unsafeError("protected-path", source, { kind: "file", configSource: source });
  const info = await existing(source, "file");
  if (!info) throw unsafeError("unreadable", source, { kind: "file", configSource: source });
  const mode = permissionBits(info.mode);
  if (info.isSymbolicLink()) throw unsafeError("symlink", source, { kind: "file", configSource: source });
  if (!info.isFile())
    throw unsafeError("not-regular-file", source, { mode, kind: "file", configSource: source });
  if (uid !== undefined) {
    if (info.uid !== uid)
      throw unsafeError("foreign-owner", source, { mode, kind: "file", configSource: source });
    const verdict = writeAccessVerdict(info.mode, [uid], info.gid);
    if (!verdict.private)
      throw unsafeError(verdict.reason, source, { mode, kind: "file", configSource: source });
  }
  const ancestry = (await userAncestryRefusal(origin, uid)) ?? (await userAncestryRefusal(source, uid));
  if (ancestry !== undefined)
    throw unsafeError(ancestry.reason, ancestry.path, {
      ...(ancestry.mode === undefined ? {} : { mode: ancestry.mode }),
      kind: "directory",
      configSource: source,
    });
};

/** A link, device, shared inode, or opaque file is never an invitation to replace it. */
const snapshot = async ({ base, file, origins }: Target): Promise<ExcludesSnapshot> => {
  const uid = process.geteuid?.() ?? process.getuid?.();
  await proveAncestry(file, uid);
  await refuseBaseLinks(base, file);
  const entry = await existing(file, "file");
  if (entry) {
    const mode = permissionBits(entry.mode);
    if (entry.isSymbolicLink()) throw unsafeError("symlink", file, { kind: "file" });
    if (!entry.isFile()) throw unsafeError("not-regular-file", file, { mode, kind: "file" });
    if (entry.nlink !== 1) throw unsafeError("hard-link", file, { mode, kind: "file" });
    if (uid !== undefined) {
      if (entry.uid !== uid) throw unsafeError("foreign-owner", file, { mode, kind: "file" });
      if (!(entry.mode & 0o200)) throw unsafeError("read-only", file, { mode, kind: "file" });
      if (entry.mode & 0o7000) throw unsafeError("special-mode-bits", file, { mode, kind: "file" });
      const verdict = writeAccessVerdict(entry.mode, [uid], entry.gid);
      if (!verdict.private) throw unsafeError(verdict.reason, file, { mode, kind: "file" });
    }
  }
  for (const origin of origins) await proveConfigSource(origin, uid, file);
  if (!entry) return { content: "", mode: undefined };
  const mode = permissionBits(entry.mode);
  let handle: ExcludesFileReadHandle;
  try {
    handle = await open(file, EXCLUDES_OPEN_FLAGS);
  } catch {
    throw unsafeError("unreadable", file, { mode, kind: "file" });
  }
  try {
    const read = await readCappedExcludesHandle(handle, entry);
    if (read.status !== "ok") throw unsafeError(read.status, file, { mode, kind: "file" });
    const content = decodeExcludesText(read.bytes);
    if (content === undefined) throw unsafeError("not-text", file, { mode, kind: "file" });
    return { content, mode: read.mode };
  } finally {
    await handle.close();
  }
};

const workTreeRelocatable = async (root: string, environment: GlobalConfigEnvironment) => {
  const [rootPhysical, home, config] = await Promise.all([
    realpath(root).catch(() => root),
    realpath(environment.HOME).catch(() => resolve(environment.HOME)),
    realpath(environment.XDG_CONFIG_HOME).catch(() => resolve(environment.XDG_CONFIG_HOME)),
  ]);
  return !(isPathWithin(rootPhysical, home) && isPathWithin(rootPhysical, config));
};

const workTreeRefusal = Effect.fnUntraced(function* (
  path: string,
  probe: ExcludesProbeHost,
  origin?: string,
  configInWorkTree = false,
): Effect.fn.Return<GitIgnoreUnsafeError | undefined> {
  const directory = yield* Effect.promise(() => nearestExistingPhysicalParent(path));
  if (directory === undefined) return undefined;
  const found = yield* gitWorkTreeAt(probe.runner, directory, probe.environment);
  if (found.status === "outside") return undefined;
  const reported = found.status === "inside" ? found.root : directory;
  const info = yield* Effect.promise(() => lstat(reported).catch(() => undefined));
  const workTreeKind: GitIgnoreWorkTreeKind | undefined =
    found.status === "inside" ? "work tree" : found.status === "git-directory" ? "git directory" : undefined;
  const configSource =
    origin === undefined ? undefined : yield* Effect.promise(() => realpath(origin).catch(() => origin));
  const relocatable =
    found.status !== "inside" || origin !== undefined
      ? undefined
      : configInWorkTree
        ? false
        : yield* Effect.promise(() => workTreeRelocatable(found.root, probe.environment));
  return new GitIgnoreUnsafeError({
    reason: "inside-git-worktree",
    path: reported,
    ...(info === undefined ? {} : { mode: permissionBits(info.mode), kind: "directory" }),
    ...(workTreeKind === undefined ? {} : { workTreeKind }),
    ...(relocatable === undefined ? {} : { workTreeRelocatable: relocatable }),
    ...(configSource === undefined ? {} : { configSource }),
  });
});

/** Proof before any write: Git work-tree boundary, then full ancestry and file privacy. */
const proveTarget = Effect.fnUntraced(function* (target: Target) {
  let configRefusal: GitIgnoreUnsafeError | undefined;
  for (const origin of target.origins) {
    configRefusal = yield* workTreeRefusal(origin, target.probe, origin);
    if (configRefusal !== undefined) break;
  }
  // The excludes file's own refusal leads, but it offers moving core.excludesFile only when no
  // config file Git reads sits in a work tree, since that config would still refuse.
  const refusal =
    (yield* workTreeRefusal(target.file, target.probe, undefined, configRefusal !== undefined)) ??
    configRefusal;
  if (refusal !== undefined) return yield* Effect.fail(refusal);
  return yield* Effect.tryPromise({
    try: () => snapshot(target),
    catch: (cause) =>
      cause instanceof GitIgnoreUnsafeError
        ? cause
        : new GitIgnoreUnsafeError({ reason: "unreadable", path: target.file }),
  });
});

/**
 * Read an unsafe target for coverage only: resolve a final symlink, verify the resolved parent
 * ancestry is write-private before opening, require a regular file, verify the opened inode, and
 * read it under the byte cap without writing. Undefined means unsafe ancestry, unreadable, a
 * special file, changed, or too large.
 */
export const readUnmanagedExcludesFile = async (
  path: string,
  ops: ExcludesFileReadOps = nodeExcludesFileReadOps,
): Promise<{ readonly content: string; readonly targetPath: string } | undefined> => {
  try {
    const targetPath = await ops.realpath(path);
    if ((await ops.ancestryRefusal(dirname(targetPath))) !== undefined) return undefined;
    const info = await ops.lstat(targetPath);
    if (!info.isFile() || info.size > MAX_EXCLUDES_BYTES) return undefined;
    const handle = await ops.open(targetPath, EXCLUDES_OPEN_FLAGS);
    try {
      const read = await readCappedExcludesHandle(handle, info);
      if (read.status !== "ok") return undefined;
      const content = decodeExcludesText(read.bytes);
      return content === undefined ? undefined : { content, targetPath };
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
};

const chainRefusalError = (refusal: PrivateWriteRefusal) =>
  unsafeError(refusal.reason, refusal.path, {
    ...(refusal.mode === undefined ? {} : { mode: refusal.mode }),
    kind: "directory",
  });

const unsafeWriteOutcome = (failure: unknown, file: string): GitIgnoreWriteOutcome => {
  if (failure instanceof GitIgnoreUnsafeError) {
    if (failure.reason === "changed")
      return { status: "failed", reason: "commit-refused", path: failure.path };
    return {
      status: "failed",
      reason: failure.reason,
      path: failure.path,
      ...(failure.mode === undefined ? {} : { mode: failure.mode }),
      ...(failure.kind === undefined ? {} : { kind: failure.kind }),
      ...(failure.configSource === undefined ? {} : { configSource: failure.configSource }),
      ...(failure.pathSetting === undefined ? {} : { pathSetting: failure.pathSetting }),
      ...(failure.workTreeKind === undefined ? {} : { workTreeKind: failure.workTreeKind }),
      ...(failure.workTreeRelocatable === undefined
        ? {}
        : { workTreeRelocatable: failure.workTreeRelocatable }),
    };
  }
  if (failure instanceof AtomicCommitAborted)
    return { status: "failed", reason: "commit-refused", path: file };
  return { status: "failed", reason: "write-failed", path: file };
};

export const readExcludesFile = Effect.fnUntraced(function* (target: Target, userDataRoot: string) {
  const original = yield* proveTarget(target);
  const root = yield* Effect.tryPromise({
    try: () =>
      realpath(userDataRoot).catch((cause: unknown) => {
        if (isErrnoCode(cause, "ENOENT")) return resolve(userDataRoot);
        throw unsafeError("unreadable", userDataRoot, { kind: "directory" });
      }),
    catch: (cause) =>
      cause instanceof GitIgnoreUnsafeError
        ? cause
        : new GitIgnoreUnsafeError({ reason: "unreadable", path: userDataRoot }),
  });
  const replace = Effect.fnUntraced(function* (content: string) {
    const proof = yield* proveTarget(target).pipe(Effect.result);
    if (Result.isFailure(proof)) return unsafeWriteOutcome(proof.failure, target.file);
    const parent = dirname(target.file);
    if (process.platform === "win32") {
      const prepared = yield* Effect.tryPromise({
        try: () => mkdir(parent, { recursive: true, mode: 0o755 }),
        catch: (cause) => cause,
      }).pipe(Effect.result);
      if (Result.isFailure(prepared)) return unsafeWriteOutcome(prepared.failure, target.file);
    } else {
      const user = process.geteuid?.() ?? process.getuid?.();
      if (user === undefined)
        return unsafeWriteOutcome(unsafeError("unreadable", parent, { kind: "directory" }), target.file);
      const created = yield* Effect.tryPromise({
        try: () =>
          ensurePrivateDirectoryChain(parent, {
            user,
            lstat,
            mode: 0o755,
            ...(target.chain?.mkdir === undefined ? {} : { mkdir: target.chain.mkdir }),
            ...(target.chain?.beforeMkdir === undefined ? {} : { beforeMkdir: target.chain.beforeMkdir }),
          }),
        catch: (cause) => cause,
      }).pipe(Effect.result);
      if (Result.isFailure(created)) return unsafeWriteOutcome(created.failure, target.file);
      if (typeof created.success !== "string")
        return unsafeWriteOutcome(chainRefusalError(created.success), target.file);
    }
    let published = false;
    // The shared chain verified and created every missing parent above; the atomic writer's
    // recursive mkdir finds the directory present and creates nothing itself.
    const written = yield* writeFileAtomicScoped(target.file, content, {
      createOnly: original.mode === undefined,
      ...(original.mode === undefined && process.platform !== "win32" ? { mode: 0o600 } : {}),
      beforeCommit: async () => {
        const current = await snapshot(target);
        if (current.mode !== original.mode || current.content !== original.content)
          throw new AtomicCommitAborted();
      },
      syncDirectory: async (dir) => {
        // Called after the rename: publication has happened even if the directory sync fails.
        published = true;
        await syncDirectory(dir);
      },
    }).pipe(Effect.scoped, Effect.result);
    if (Result.isSuccess(written)) return { status: "published", path: target.file } as const;
    if (published) return { status: "sync-failed", path: target.file } as const;
    return unsafeWriteOutcome(written.failure, target.file);
  });
  return { root, content: original.content, replace };
});
