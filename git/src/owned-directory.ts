import { type BigIntStats, constants } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { isErrnoCode } from "@lando/sdk/errno";
import { inheritAccess } from "@lando/state-store/replaced-access";
import { Effect } from "effect";
import { copyRegular } from "./git-view.ts";
import { gitFs } from "./inert-git.ts";
import { type FolderMove, retryHeldOpen } from "./placement.ts";
import { GitRepositoryError } from "./repository-error.ts";
import { removeGitFolder } from "./staging.ts";

export type DirectoryIdentity = {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
};

export const directoryIdentityOf = (info: BigIntStats): DirectoryIdentity => ({
  dev: info.dev,
  ino: info.ino,
  birthtimeNs: info.birthtimeNs > 0n ? info.birthtimeNs : 0n,
});

export const sameDirectoryIdentity = (left: DirectoryIdentity, right: DirectoryIdentity) =>
  left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;

const samePath = (left: string, right: string) =>
  process.platform === "win32"
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right);

const replaced = (path: string) =>
  new GitRepositoryError({
    reason: "git-redirected",
    message: `The folder at ${JSON.stringify(path)} was replaced or is reached through a link.`,
    remediation: "Inspect that folder and retry.",
    paths: [path],
  });

const openFlags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

const withRealPaths = <A>(paths: readonly string[], effect: Effect.Effect<A, GitRepositoryError>) =>
  effect.pipe(
    mapFailures(
      (error) =>
        new GitRepositoryError({
          reason: error.reason,
          message: error.message,
          remediation: error.remediation,
          paths: [...paths],
        }),
    ),
  );

const ownedFs = <A>(
  paths: readonly string[],
  read: (signal: AbortSignal) => Promise<A>,
  message: string,
  reason?: GitRepositoryError["reason"],
) => withRealPaths(paths, gitFs(read, message, reason));

const openHandle = (path: string, display = path) =>
  ownedFs(
    [display],
    async () => {
      try {
        return await open(path, openFlags);
      } catch (cause) {
        if (isErrnoCode(cause, "ELOOP") || isErrnoCode(cause, "ENOTDIR") || isErrnoCode(cause, "ENOENT"))
          throw replaced(display);
        throw cause;
      }
    },
    "Could not open the folder.",
  );

const handleIdentity = (handle: FileHandle, display: string) =>
  ownedFs(
    [display],
    async () => {
      const info = await handle.stat({ bigint: true });
      if (!info.isDirectory()) throw replaced(display);
      return { identity: directoryIdentityOf(info), mode: info.mode, gid: Number(info.gid) };
    },
    "Could not verify the folder.",
    "git-redirected",
  );

const currentIdentity = (path: string) =>
  ownedFs(
    [path],
    async () => {
      try {
        const info = await lstat(path, { bigint: true });
        return info.isDirectory() && !info.isSymbolicLink() ? directoryIdentityOf(info) : undefined;
      } catch (cause) {
        if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return undefined;
        throw cause;
      }
    },
    "Could not verify the folder.",
    "git-redirected",
  );

const writeData = (path: string, data: Parameters<typeof writeFile>[1], mode: number, display: string) =>
  ownedFs(
    [display],
    async () => {
      try {
        await writeFile(path, data, { flag: "wx", mode });
      } catch (cause) {
        if (
          isErrnoCode(cause, "EEXIST") ||
          isErrnoCode(cause, "ELOOP") ||
          isErrnoCode(cause, "ENOTDIR") ||
          isErrnoCode(cause, "EISDIR")
        )
          throw replaced(display);
        throw cause;
      }
    },
    "Could not write the worktree's metadata file.",
  );

export type OwnedDirectory = {
  readonly path: string;
  readonly identity: DirectoryIdentity;
  readonly access: { readonly fd: number; readonly mode: bigint; readonly gid: number };
  readonly isCurrent: Effect.Effect<boolean>;
  /** A path that reaches `name` through this verified folder for one step only. */
  readonly childPath: (name: string) => Effect.Effect<string, GitRepositoryError>;
  readonly stat: (name: string) => Effect.Effect<BigIntStats | undefined, GitRepositoryError>;
  readonly remove: (name: string) => Effect.Effect<void, GitRepositoryError>;
  readonly removeEmpty: (
    name: string,
  ) => Effect.Effect<"removed" | "absent" | "not-empty", GitRepositoryError>;
  readonly openDirectory: (name: string) => Effect.Effect<OwnedDirectory, GitRepositoryError>;
  readonly createDirectory: (
    name: string,
    mode: number,
  ) => Effect.Effect<OwnedDirectory | undefined, GitRepositoryError>;
  readonly move: (
    name: string,
    target: OwnedDirectory,
    targetName: string,
  ) => Effect.Effect<FolderMove, GitRepositoryError>;
  readonly setMode: (mode: number) => Effect.Effect<void, GitRepositoryError>;
  readonly inheritAccess: (parent: OwnedDirectory) => Effect.Effect<boolean, GitRepositoryError>;
  readonly writeFile: (
    name: string,
    data: Parameters<typeof writeFile>[1],
    mode: number,
  ) => Effect.Effect<void, GitRepositoryError>;
  readonly copyFile: (
    name: string,
    source: string,
    mode: number,
  ) => Effect.Effect<boolean, GitRepositoryError>;
  readonly makeDirectory: (name: string, mode: number) => Effect.Effect<OwnedDirectory, GitRepositoryError>;
  readonly unlink: (name: string) => Effect.Effect<void, GitRepositoryError>;
  readonly close: Effect.Effect<void>;
};

const adoptChild = (path: string, name: string, childHandle: FileHandle) =>
  Effect.gen(function* () {
    const child = join(path, name);
    const { identity, mode, gid } = yield* handleIdentity(childHandle, child);
    if (process.platform !== "linux") {
      const current = yield* currentIdentity(child);
      if (current === undefined || !sameDirectoryIdentity(current, identity))
        return yield* Effect.fail(replaced(child));
    }
    return makeOwnedDirectory(child, childHandle, identity, mode, gid);
  }).pipe(Effect.onError(() => Effect.promise(() => childHandle.close()).pipe(Effect.ignore)));

const makeOwnedDirectory = (
  path: string,
  handle: FileHandle,
  identity: DirectoryIdentity,
  mode: bigint,
  gid: number,
): OwnedDirectory => {
  let closed = false;
  const writePath = Effect.fnUntraced(function* (name: string) {
    if (process.platform === "linux") return join("/proc/self/fd", String(handle.fd), name);
    const current = yield* currentIdentity(path);
    if (current === undefined || !sameDirectoryIdentity(current, identity))
      return yield* Effect.fail(replaced(path));
    return join(path, name);
  });
  const isCurrent = currentIdentity(path).pipe(
    Effect.map((current) => current !== undefined && sameDirectoryIdentity(current, identity)),
    Effect.catch(() => Effect.succeed(false)),
  );
  const directory: OwnedDirectory = {
    path,
    identity,
    access: { fd: handle.fd, mode, gid },
    isCurrent,
    childPath: writePath,
    stat: (name) =>
      Effect.flatMap(writePath(name), (target) =>
        ownedFs(
          [join(path, name)],
          async () => {
            try {
              return await lstat(target, { bigint: true });
            } catch (cause) {
              if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return undefined;
              throw cause;
            }
          },
          "Could not inspect the worktree folder.",
        ),
      ),
    remove: (name) =>
      Effect.uninterruptible(
        Effect.flatMap(writePath(name), (target) =>
          ownedFs([join(path, name)], () => removeGitFolder(target), "Could not remove the worktree folder."),
        ),
      ),
    removeEmpty: (name) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const target = yield* writePath(name);
          return yield* ownedFs(
            [join(path, name)],
            async () => {
              try {
                await rmdir(target);
                return "removed" as const;
              } catch (cause) {
                if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return "absent" as const;
                if (isErrnoCode(cause, "ENOTEMPTY") || isErrnoCode(cause, "EEXIST"))
                  return "not-empty" as const;
                throw cause;
              }
            },
            "Could not remove an empty worktree folder.",
          );
        }),
      ),
    openDirectory: (name) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const target = yield* writePath(name);
          const childHandle = yield* openHandle(target, join(path, name));
          return yield* adoptChild(path, name, childHandle);
        }),
      ),
    createDirectory: (name, mode) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const target = yield* writePath(name);
          const child = join(path, name);
          const created = yield* ownedFs(
            [child],
            async () => {
              try {
                await mkdir(target, { mode });
                return true;
              } catch (cause) {
                if (isErrnoCode(cause, "EEXIST")) return false;
                if (isErrnoCode(cause, "ENOTDIR")) throw replaced(child);
                throw cause;
              }
            },
            "Could not prepare the folder.",
          );
          if (!created) return undefined;
          const childHandle = yield* openHandle(target, child);
          return yield* adoptChild(path, name, childHandle);
        }),
      ),
    move: (name, target, targetName) =>
      retryHeldOpen(
        Effect.gen(function* () {
          const from = yield* writePath(name);
          const to = yield* target.childPath(targetName);
          return yield* ownedFs(
            [join(path, name), join(target.path, targetName)],
            async () => {
              try {
                await rename(from, to);
                return "moved" as const;
              } catch (cause) {
                if (isErrnoCode(cause, "EXDEV")) return "cross-device" as const;
                if (
                  ["EPERM", "EBUSY", "EACCES"].some(
                    (code) => process.platform === "win32" && isErrnoCode(cause, code),
                  )
                )
                  return "held" as const;
                throw cause;
              }
            },
            "Could not move the worktree folder.",
          );
        }),
      ),
    setMode: (mode) =>
      process.platform === "win32"
        ? Effect.void
        : ownedFs(
            [path],
            async () => {
              await handle.chmod(mode);
            },
            "Could not keep the worktree destination's mode.",
          ),
    inheritAccess: (parent) =>
      ownedFs([path], () => inheritAccess(parent.access, handle), "Could not inherit access."),
    writeFile: (name, data, mode) =>
      Effect.uninterruptible(
        Effect.flatMap(writePath(name), (target) => writeData(target, data, mode, join(path, name))),
      ),
    copyFile: (name, source, mode) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const target = yield* writePath(name);
          return yield* withRealPaths(
            [join(path, name)],
            copyRegular(source, target, {
              flag: "wx",
              mode,
              message: "Could not write the worktree's metadata file.",
              reason: "git-redirected",
            }),
          );
        }),
      ),
    makeDirectory: (name, mode) =>
      Effect.flatMap(directory.createDirectory(name, mode), (created) =>
        created === undefined ? Effect.fail(replaced(join(path, name))) : Effect.succeed(created),
      ),
    unlink: (name) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const target = yield* writePath(name);
          yield* ownedFs(
            [join(path, name)],
            async () => {
              try {
                await unlink(target);
              } catch (cause) {
                if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return;
                throw cause;
              }
            },
            "Could not update the worktree's metadata file.",
          );
        }),
      ),
    close: Effect.uninterruptible(
      Effect.suspend(() => {
        if (closed) return Effect.void;
        closed = true;
        return Effect.promise(() => handle.close()).pipe(Effect.ignore);
      }),
    ),
  };
  return directory;
};

export const openOwnedDirectory = Effect.fnUntraced(function* (path: string) {
  const handle = yield* openHandle(path);
  const setup = Effect.gen(function* () {
    const { identity, mode, gid } = yield* handleIdentity(handle, path);
    // Only the open handle can say where it points: a swapped folder can change between two steps by path.
    const physical = yield* ownedFs(
      [path],
      () =>
        process.platform === "linux" ? readlink(join("/proc/self/fd", String(handle.fd))) : realpath(path),
      "Could not verify the folder.",
      "git-redirected",
    );
    if (!samePath(path, physical)) return yield* Effect.fail(replaced(path));
    const current = yield* currentIdentity(path);
    if (current === undefined || !sameDirectoryIdentity(current, identity))
      return yield* Effect.fail(replaced(path));
    return makeOwnedDirectory(path, handle, identity, mode, gid);
  });
  return yield* setup.pipe(Effect.onError(() => Effect.promise(() => handle.close()).pipe(Effect.ignore)));
});
