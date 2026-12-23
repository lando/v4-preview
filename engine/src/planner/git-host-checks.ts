import { posix, win32 } from "node:path";

import { FileNotFoundError } from "@lando/sdk/errors";
import {
  type MountPlan,
  type ServicePlan,
  parseContainerDestination,
  serviceAppMount,
} from "@lando/sdk/schema";
import type { FileSystem, FileSystemError } from "@lando/sdk/services";
import { type Context, Effect, Schema } from "effect";

/**
 * Host mount sources, the container paths git resolves to, and the translated
 * metadata file contents container git needs when the host spelling (a Windows
 * drive or UNC path, or backslash separators) does not resolve inside a POSIX
 * container. A null content means the host file already resolves unchanged.
 */
const GitDirectories = Schema.Struct({
  gitDir: Schema.String,
  commonDir: Schema.String,
  containerGitDir: Schema.String,
  containerCommonDir: Schema.String,
  gitFileContent: Schema.NullOr(Schema.String),
  commonDirFileContent: Schema.NullOr(Schema.String),
});
type GitDirectories = typeof GitDirectories.Type;

export const GitHostCheck = Schema.Struct({
  /** Host path of the app root's `.git` entry. */
  path: Schema.String,
  /** Container app-mount target that relative gitfile paths resolve from. */
  target: Schema.String,
  directories: Schema.NullOr(GitDirectories),
});
export type GitHostCheck = typeof GitHostCheck.Type;

/** A drive-letter or UNC path: unambiguously a Windows host path, unlike a rooted `/path`. */
const isWin32Absolute = (value: string): boolean =>
  /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("\\\\");

const metadataPath = (value: string): string | null =>
  value.length === 0 ||
  /[\r\n\0]/u.test(value) ||
  // A drive-relative path (`C:repo`) resolves against a per-drive working
  // directory Lando does not control, so it never names a directory reliably.
  /^[A-Za-z]:(?![\\/])/u.test(value)
    ? null
    : value;

/**
 * The container path a Windows host directory mounts at: `C:\Users\u\repo\.git`
 * becomes `/mnt/c/Users/u/repo/.git`, and a UNC share becomes
 * `/mnt/unc/server/share/repo/.git`. The spelling is only a stable, unique
 * container address; the provider translates the bind source itself.
 */
const win32ContainerPath = (hostPath: string): string | null => {
  const extended = hostPath.startsWith("\\\\?\\") ? hostPath.slice("\\\\?\\".length) : hostPath;
  const unc = /^UNC\\/iu.test(extended) ? `\\\\${extended.slice("UNC\\".length)}` : extended;
  const segments = unc.split(/[\\/]+/u).filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.some((segment) => segment === "..")) return null;
  if (/^[A-Za-z]:$/u.test(segments[0] ?? "")) {
    const [drive, ...rest] = segments;
    return `/mnt/${(drive ?? "").charAt(0).toLowerCase()}${rest.length === 0 ? "" : `/${rest.join("/")}`}`;
  }
  return segments.length === 0 ? null : `/mnt/unc/${segments.join("/")}`;
};

/** Resolve a metadata path on the host, in the flavor of the path it is relative to. */
const hostResolve = (base: string, value: string): string =>
  isWin32Absolute(value) || isWin32Absolute(base) ? win32.resolve(base, value) : posix.resolve(base, value);

const hostDirname = (path: string): string =>
  isWin32Absolute(path) ? win32.dirname(path) : posix.dirname(path);

const hostJoin = (dir: string, name: string): string =>
  isWin32Absolute(dir) ? win32.join(dir, name) : posix.join(dir, name);

const isHostRoot = (dir: string): boolean =>
  isWin32Absolute(dir) ? win32.parse(dir).root === dir : dir === "/";

/**
 * Where a resolved host directory mounts in the container. A relative metadata
 * path with forward slashes resolves from the container base exactly as
 * container git resolves it, so no file needs translating. An absolute POSIX
 * path mounts at itself. Anything else (Windows absolute, backslash relative)
 * mounts at the translation of the resolved host directory, and the metadata
 * file that named it gets a translated overlay.
 */
const containerDir = (base: string, metadata: string, hostDir: string): string | null => {
  if (!metadata.startsWith("/") && !isWin32Absolute(metadata) && !metadata.includes("\\"))
    return posix.resolve(base, metadata);
  // A backslash inside a POSIX relative path is a filename character, not a
  // separator, when the host directory itself is POSIX.
  if (!metadata.startsWith("/") && !isWin32Absolute(metadata) && !isWin32Absolute(hostDir))
    return posix.resolve(base, metadata);
  if (metadata.startsWith("/") && (!metadata.startsWith("//") || !isWin32Absolute(hostDir)))
    return posix.resolve(metadata);
  return isWin32Absolute(hostDir) ? win32ContainerPath(hostDir) : null;
};

export const readGitDirectories = Effect.fnUntraced(
  function* (
    path: string,
    target: string,
    fileSystem: Context.Service.Shape<typeof FileSystem> | undefined,
  ): Effect.fn.Return<GitDirectories | null, FileSystemError> {
    if (fileSystem === undefined || !target.startsWith("/")) return null;
    if (!path.startsWith("/") && !isWin32Absolute(path)) return null;
    if (!(yield* fileSystem.stat(path)).isFile) return null;
    const content = yield* fileSystem.readText(path);
    if (!content.startsWith("gitdir:")) return null;
    const gitPath = metadataPath(content.slice("gitdir:".length).trim());
    if (gitPath === null) return null;
    const gitDir = hostResolve(hostDirname(path), gitPath);
    const containerGitDir = containerDir(target, gitPath, gitDir);
    if (containerGitDir === null || isHostRoot(gitDir)) return null;
    const commonText = yield* fileSystem.readText(hostJoin(gitDir, "commondir")).pipe(
      Effect.catchIf(
        (error) => error instanceof FileNotFoundError,
        () => Effect.succeed(null),
      ),
    );
    const common = commonText === null ? null : metadataPath(commonText.trim());
    if (commonText !== null && common === null) return null;
    const commonDir = common === null ? gitDir : hostResolve(gitDir, common);
    const containerCommonDir =
      common === null ? containerGitDir : containerDir(containerGitDir, common, commonDir);
    if (containerCommonDir === null || isHostRoot(commonDir)) return null;
    for (const destination of [containerGitDir, containerCommonDir]) {
      if (!parseContainerDestination(destination).ok) return null;
    }
    // Only real Git directories are mounted; `gitdir: /etc` must not expose arbitrary host paths.
    if (!(yield* fileSystem.stat(hostJoin(gitDir, "HEAD"))).isFile) return null;
    if (!(yield* fileSystem.stat(hostJoin(commonDir, "HEAD"))).isFile) return null;
    return {
      gitDir,
      commonDir,
      containerGitDir,
      containerCommonDir,
      gitFileContent:
        posix.resolve(target, gitPath) === containerGitDir ? null : `gitdir: ${containerGitDir}\n`,
      commonDirFileContent:
        common === null || posix.resolve(containerGitDir, common) === containerCommonDir
          ? null
          : `${containerCommonDir}\n`,
    };
  },
  Effect.catch(() => Effect.succeed(null)),
);

export const sameGitDirectories = (left: GitDirectories | null, right: GitDirectories | null): boolean =>
  left === null || right === null
    ? left === right
    : left.gitDir === right.gitDir &&
      left.commonDir === right.commonDir &&
      left.containerGitDir === right.containerGitDir &&
      left.containerCommonDir === right.containerCommonDir &&
      left.gitFileContent === right.gitFileContent &&
      left.commonDirFileContent === right.commonDirFileContent;

export const worktreeGitMounts = (
  service: ServicePlan,
  directories: GitHostCheck["directories"],
): readonly MountPlan[] => {
  const appMount = serviceAppMount(service);
  if (directories === null || appMount === undefined) return [];
  const gitTarget = parseContainerDestination(`${appMount.target}/.git`);
  if (gitTarget.ok && service.mounts.some((mount) => mount.target === gitTarget.value)) return [];
  const { gitDir, commonDir, containerGitDir, containerCommonDir, gitFileContent, commonDirFileContent } =
    directories;
  const pairs: ReadonlyArray<readonly [source: string, target: string]> =
    containerGitDir === containerCommonDir || containerGitDir.startsWith(`${containerCommonDir}/`)
      ? [[commonDir, containerCommonDir]]
      : [
          [commonDir, containerCommonDir],
          [gitDir, containerGitDir],
        ];
  const binds = pairs.flatMap(([source, destination]): MountPlan[] => {
    const target = parseContainerDestination(destination);
    if (!target.ok) return [];
    // Authored mounts and storage at the destination always win over derived Git support.
    if (service.mounts.some((mount) => mount.target === target.value)) return [];
    return [
      {
        type: "bind",
        origin: "derived",
        source,
        target: target.value,
        readOnly: appMount.readOnly,
        createHostPath: false,
        realization: "passthrough",
      },
    ];
  });
  // Translated metadata files: container git cannot resolve a Windows gitfile
  // or commondir spelling, so a read-only inline file shadows it with the
  // container path. The host files are never rewritten.
  // The commondir overlay shadows a file inside the git-dir bind, so it is
  // only planned when that bind is: an authored mount at the destination owns
  // the tree there, and the file the overlay would cover may not exist.
  const gitDirBound = binds.some(
    (mount) => mount.target === containerGitDir || containerGitDir.startsWith(`${mount.target}/`),
  );
  const overlays: ReadonlyArray<readonly [destination: string, content: string | null]> = [
    [`${appMount.target}/.git`, gitFileContent],
    [`${containerGitDir}/commondir`, gitDirBound ? commonDirFileContent : null],
  ];
  const files = overlays.flatMap(([destination, content]): MountPlan[] => {
    if (content === null) return [];
    const target = parseContainerDestination(destination);
    if (!target.ok) return [];
    if (service.mounts.some((mount) => mount.target === target.value)) return [];
    if (binds.some((mount) => mount.target === target.value)) return [];
    return [
      { type: "inline", origin: "derived", target: target.value, content, mode: 0o444, readOnly: true },
    ];
  });
  return [...binds, ...files];
};
