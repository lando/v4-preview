import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { readGlobalExcludesConfig } from "@lando/git/repository";
import { isPathWithin, resolveHostHome } from "@lando/paths";
import { hostPathIsAbsolute } from "@lando/paths/host-directory";
import { isErrnoCode } from "@lando/sdk/errors";
import { ProcessRunner } from "@lando/sdk/services";
import { AtomicCommitAborted, writeFileAtomicScoped } from "@lando/state-store/atomic";
import { Effect, Option } from "effect";
import { writeAccessIsPrivate } from "../host/private-group.ts";
import * as BunProcessRunner from "./process-runner.ts";

export interface GitIgnoreHost {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly userDataRoot: string;
}

const knownAbsolutePath = (path: string) => hostPathIsAbsolute(path) && !/[\0\r\n\ufffd]/u.test(path);
const safePath = (path: string) => knownAbsolutePath(path) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(path);

export const findExcludesFile = Effect.fnUntraced(function* ({ env }: GitIgnoreHost) {
  const home = resolveHostHome({ env });
  const path = (env.PATH ?? env.Path ?? "")
    .split(delimiter)
    .filter((dir) => safePath(dir))
    .join(delimiter);
  if ((!env.HOME && !env.USERPROFILE) || !path) return { status: "unavailable" } as const;
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  if (!safePath(home) || !safePath(config)) return { status: "unsafe" } as const;
  const global = env.GIT_CONFIG_GLOBAL;
  if (global !== undefined && !safePath(global)) return { status: "unsafe" } as const;
  const runner =
    Option.getOrUndefined(yield* Effect.serviceOption(ProcessRunner)) ?? BunProcessRunner.service;
  const discovery = yield* readGlobalExcludesConfig(runner, {
    PATH: path,
    HOME: home,
    XDG_CONFIG_HOME: config,
    ...(global === undefined ? {} : { GIT_CONFIG_GLOBAL: global }),
    ...(env.GIT_CONFIG_NOSYSTEM === "1" ? { GIT_CONFIG_NOSYSTEM: "1" } : {}),
    ...(env.SystemRoot ? { SystemRoot: env.SystemRoot } : {}),
  });
  let file: string;
  let origin: string | undefined;
  switch (discovery.status) {
    case "unsafe":
    case "unavailable":
      return { status: discovery.status } as const;
    case "absent":
      file = join(config, "git", "ignore");
      break;
    case "configured":
      ({ file, origin } = discovery);
      break;
    default:
      return discovery satisfies never;
  }
  // null means explicitly disabled; a missing discoveredPath means discovery failed.
  if (file === "") return { status: "unsafe", discoveredPath: null } as const;
  if (!knownAbsolutePath(file)) return { status: "unsafe" } as const;
  // Preserve the raw path for purge: resolving ".." lexically can cross a symlink.
  if (!safePath(file)) return { status: "unsafe", discoveredPath: file } as const;
  const discoveredPath = resolve(file);
  const base = [home, config].find((root) => isPathWithin(root, file));
  // A discovered path can warrant purge protection even when we must never edit it.
  if (
    !base ||
    /(?:^|[\\/])\.git(?:[\\/]|$)/iu.test(file) ||
    resolve(base) === discoveredPath ||
    [join(home, ".gitconfig"), join(config, "git", "config"), global, origin].some(
      (source) => source !== undefined && resolve(source) === discoveredPath,
    )
  )
    return { status: "unsafe", discoveredPath } as const;
  return {
    status: "editable",
    discoveredPath,
    target: { file: discoveredPath, base: resolve(base), origin, roots: [home, config] },
    probe: { runner, path, systemRoot: env.SystemRoot },
  } as const;
});

interface Target {
  readonly base: string;
  readonly file: string;
  readonly origin: string | undefined;
  readonly roots: readonly string[];
}

const existing = async (file: string) => {
  try {
    return await lstat(file);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  }
};

const checkParents = async (base: string, file: string) => {
  const uid = process.getuid?.();
  for (let dir = dirname(file); isPathWithin(base, dir); dir = dirname(dir)) {
    const info = await existing(dir);
    if (
      info &&
      (!info.isDirectory() ||
        (uid !== undefined &&
          (info.uid !== uid ||
            ((info.mode & 0o1000) === 0 && !writeAccessIsPrivate(info.mode, uid, info.gid)))) ||
        (await existing(join(dir, ".git"))))
    )
      throw new AtomicCommitAborted();
    if (dir === base || dir === dirname(dir)) break;
  }
};

/** A link, device, shared inode, or opaque file is never an invitation to replace it. */
const snapshot = async ({ base, file, origin, roots }: Target) => {
  const uid = process.getuid?.();
  if (origin !== undefined) {
    const source = await realpath(origin);
    const root = roots.find((candidate) => isPathWithin(candidate, source));
    const info = await lstat(source);
    if (
      !root ||
      source === file ||
      !info.isFile() ||
      (uid !== undefined && (info.uid !== uid || !writeAccessIsPrivate(info.mode, uid, info.gid)))
    )
      throw new AtomicCommitAborted();
    await checkParents(resolve(root), source);
  }
  await checkParents(base, file);
  const entry = await existing(file);
  if (!entry) return { content: "", mode: undefined };
  if (
    !entry.isFile() ||
    entry.nlink !== 1 ||
    (uid !== undefined &&
      (entry.uid !== uid ||
        !(entry.mode & 0o200) ||
        entry.mode & 0o7000 ||
        !writeAccessIsPrivate(entry.mode, uid, entry.gid)))
  )
    throw new AtomicCommitAborted();
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const current = await handle.stat();
    if (current.dev !== entry.dev || current.ino !== entry.ino || current.size > 1024 * 1024)
      throw new AtomicCommitAborted();
    const bytes = await handle.readFile();
    if (bytes.includes(0)) throw new AtomicCommitAborted();
    return {
      content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      mode: current.mode & 0o777,
    };
  } finally {
    await handle.close();
  }
};

export const readExcludesFile = (target: Target, userDataRoot: string) =>
  Effect.tryPromise(async () => {
    const original = await snapshot(target);
    const root = await realpath(userDataRoot).catch((cause: unknown) => {
      if (isErrnoCode(cause, "ENOENT")) return resolve(userDataRoot);
      throw cause;
    });
    return {
      root,
      content: original.content,
      replace: (content: string) =>
        writeFileAtomicScoped(target.file, content, {
          createOnly: original.mode === undefined,
          mode: original.mode ?? (process.platform === "win32" ? 0o644 : 0o600),
          beforeCommit: async () => {
            const current = await snapshot(target);
            if (current.mode !== original.mode || current.content !== original.content)
              throw new AtomicCommitAborted();
          },
        }).pipe(Effect.scoped, Effect.match({ onSuccess: () => true, onFailure: () => false })),
    };
  });
