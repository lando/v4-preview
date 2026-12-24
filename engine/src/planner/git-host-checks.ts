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
 * Host mount sources and the container paths git resolves to. `gitFileContent` is the gitfile text
 * container git needs in place of the host's, or null when it can follow the host's own.
 */
const GitDirectories = Schema.Struct({
  gitDir: Schema.String,
  commonDir: Schema.String,
  containerGitDir: Schema.String,
  containerCommonDir: Schema.String,
  gitFileContent: Schema.NullOr(Schema.String),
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

const windowsDrivePath = /^([A-Za-z]):[\\/](.*)$/u;

/**
 * Where a gitfile's path lands in the container. A relative or POSIX path resolves as git itself
 * resolves it there. A drive path cannot, so `C:/repo/.git` gets the address `/mnt/c/repo/.git`.
 */
const containerPath = (base: string, metadata: string): string => {
  const drive = windowsDrivePath.exec(metadata);
  return drive === null
    ? posix.resolve(base, metadata)
    : posix.resolve(`/mnt/${drive[1]?.toLowerCase()}`, drive[2] ?? "");
};

/**
 * A metadata path git resolves on this host. Git for Windows writes forward slashes, absolute with a
 * drive or relative, so any other Windows spelling (backslashes, no drive, UNC, `C:repo`) is refused.
 */
const metadataPath = (value: string, windowsHost: boolean): string | null => {
  if (value.length === 0 || /[\r\n\0]/u.test(value)) return null;
  const refused = windowsHost
    ? /^\/|\\|^[A-Za-z]:(?!\/)/u.test(value)
    : !value.startsWith("/") && win32.isAbsolute(value);
  return refused ? null : value;
};

export const readGitDirectories = Effect.fnUntraced(
  function* (
    path: string,
    target: string,
    fileSystem: Context.Service.Shape<typeof FileSystem> | undefined,
  ): Effect.fn.Return<GitDirectories | null, FileSystemError> {
    const windowsHost = windowsDrivePath.test(path);
    if (fileSystem === undefined || !(windowsHost || path.startsWith("/")) || !target.startsWith("/"))
      return null;
    const host = windowsHost ? win32 : posix;
    if (!(yield* fileSystem.stat(path)).isFile) return null;
    const content = yield* fileSystem.readText(path);
    if (!content.startsWith("gitdir:")) return null;
    const gitPath = metadataPath(content.slice("gitdir:".length).trim(), windowsHost);
    if (gitPath === null) return null;
    const gitDir = host.resolve(host.dirname(path), gitPath);
    const containerGitDir = containerPath(target, gitPath);
    const commonText = yield* fileSystem.readText(host.join(gitDir, "commondir")).pipe(
      Effect.catchIf(
        (error) => error instanceof FileNotFoundError,
        () => Effect.succeed(null),
      ),
    );
    const common = commonText === null ? null : metadataPath(commonText.trim(), windowsHost);
    if (commonText !== null && common === null) return null;
    // Git writes a relative commondir, which container git follows itself. Lando translates only the gitfile.
    if (common !== null && windowsDrivePath.test(common)) return null;
    const commonDir = common === null ? gitDir : host.resolve(gitDir, common);
    const containerCommonDir = common === null ? containerGitDir : posix.resolve(containerGitDir, common);
    if (host.parse(gitDir).root === gitDir || host.parse(commonDir).root === commonDir) return null;
    for (const destination of [containerGitDir, containerCommonDir]) {
      if (!parseContainerDestination(destination).ok) return null;
    }
    // Only real Git directories are mounted; `gitdir: /etc` must not expose arbitrary host paths.
    if (!(yield* fileSystem.stat(host.join(gitDir, "HEAD"))).isFile) return null;
    if (!(yield* fileSystem.stat(host.join(commonDir, "HEAD"))).isFile) return null;
    return {
      gitDir,
      commonDir,
      containerGitDir,
      containerCommonDir,
      gitFileContent: windowsDrivePath.test(gitPath) ? `gitdir: ${containerGitDir}\n` : null,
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
      left.gitFileContent === right.gitFileContent;

export const worktreeGitMounts = (
  service: ServicePlan,
  directories: GitHostCheck["directories"],
): readonly MountPlan[] => {
  const appMount = serviceAppMount(service);
  if (directories === null || appMount === undefined) return [];
  const gitTarget = parseContainerDestination(`${appMount.target}/.git`);
  if (gitTarget.ok && service.mounts.some((mount) => mount.target === gitTarget.value)) return [];
  const { gitDir, commonDir, containerGitDir, containerCommonDir, gitFileContent } = directories;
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
  if (!gitTarget.ok || gitFileContent === null) return binds;
  // Its own read-only file mounted over the gitfile, so the user's file on the host never changes.
  return [
    ...binds,
    {
      type: "inline",
      origin: "derived",
      target: gitTarget.value,
      content: gitFileContent,
      mode: 0o444,
      readOnly: true,
    },
  ];
};
