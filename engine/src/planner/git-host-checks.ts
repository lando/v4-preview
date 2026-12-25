import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

import { FileNotFoundError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type BindMountPlan,
  type LandoCommandWarning,
  type MountPlan,
  type ServicePlan,
  parseContainerDestination,
  serviceAppMount,
} from "@lando/sdk/schema";
import type { FileSystem, FileSystemError } from "@lando/sdk/services";
import { type Cause, type Context, Effect, Schema } from "effect";

/**
 * The repository a listed worktree belongs to: its physical host directory and the container path git
 * resolves it to. `gitFileContent` is the gitfile text container git needs in place of the host's, or
 * null when it can follow the host's own.
 */
const GitDirectories = Schema.Struct({
  commonDir: Schema.String,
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

/** The real path behind every link. Throws when a component is missing. */
const nativePhysicalPath = (path: string): string => realpathSync.native(path);

type ListedWorktree =
  | { readonly listed: true; readonly directories: GitDirectories }
  /** Everything matches except that the repository records this worktree somewhere else. */
  | { readonly listed: false; readonly commonDir: string };

type HostPath = typeof posix;

/** Spellings of one path on a disk that ignores case and Unicode normalization, as on macOS. */
const foldPath = (path: string): string => path.normalize("NFC").toLowerCase();

const isInside = (host: HostPath, folder: string, path: string): boolean => {
  const relative = host.relative(folder, path);
  return !host.isAbsolute(relative) && relative.split(host.sep)[0] !== "..";
};

/**
 * Whether a directory lies inside another repository. A container that has that repository mounted can
 * build or replace anything in it, `HEAD` included, but cannot rename the mounted folder itself.
 */
const isInsideRepository = Effect.fnUntraced(function* (
  host: HostPath,
  directory: string,
  fileSystem: Context.Service.Shape<typeof FileSystem>,
): Effect.fn.Return<boolean, FileSystemError> {
  for (let folder = host.dirname(directory); ; folder = host.dirname(folder)) {
    if (/\.git$/iu.test(folder)) return true;
    const head = yield* fileSystem.stat(host.join(folder, "HEAD")).pipe(
      Effect.catchIf(
        (error) => error instanceof FileNotFoundError,
        () => Effect.succeed(undefined),
      ),
    );
    if (head?.isFile === true) return true;
    if (host.dirname(folder) === folder) return false;
  }
});

/**
 * Read an app root's gitfile and prove that its repository lists this app root as a worktree.
 *
 * A container can write the gitfile, so naming a repository there authorizes nothing. The proof is
 * `<common>/worktrees/<id>/gitdir`, which `git worktree add` writes on the repository's side. It counts
 * only when `<common>` is where that directory physically is, and is in no folder the app's containers
 * could have built it in: the app root, or another repository.
 */
const readWorktree = Effect.fnUntraced(
  function* (
    path: string,
    target: string,
    fileSystem: Context.Service.Shape<typeof FileSystem> | undefined,
    physicalPath: (path: string) => string,
  ): Effect.fn.Return<ListedWorktree | null, FileSystemError | Cause.UnknownError> {
    const windowsHost = windowsDrivePath.test(path);
    if (fileSystem === undefined || !(windowsHost || path.startsWith("/")) || !target.startsWith("/"))
      return null;
    const host = windowsHost ? win32 : posix;
    const givenRoot = host.dirname(path);
    if (!(yield* fileSystem.stat(path)).isFile) return null;
    const content = yield* fileSystem.readText(path);
    if (!content.startsWith("gitdir:")) return null;
    const gitPath = metadataPath(content.slice("gitdir:".length).trim(), windowsHost);
    if (gitPath === null) return null;

    // `physicalPath` reads the host itself, so the service must first allow the path: linting a candidate refuses it.
    const namedGitDir = host.resolve(givenRoot, gitPath);
    yield* fileSystem.stat(namedGitDir);
    const physical = (candidate: string) => Effect.try(() => physicalPath(candidate));
    const appRoot = yield* physical(givenRoot);
    const gitDir = yield* physical(namedGitDir);
    const worktrees = host.dirname(gitDir);
    const commonDir = host.dirname(worktrees);
    if (host.basename(worktrees) !== "worktrees" || host.parse(commonDir).root === commonDir) return null;
    if (isInside(host, appRoot, gitDir)) return null;

    const containerGitDir = containerPath(target, gitPath);
    const containerCommonDir = posix.resolve(containerGitDir, "../..");
    const containerWorktree = posix.join(containerCommonDir, "worktrees", host.basename(gitDir));
    // The disk resolved the gitfile's spelling to `gitDir`, so a difference it ignored is the same folder.
    if (foldPath(containerGitDir) !== foldPath(containerWorktree)) return null;
    if (!parseContainerDestination(containerCommonDir).ok) return null;

    const read = (name: string) =>
      Effect.map(fileSystem.readText(host.join(gitDir, name)), (text) =>
        metadataPath(text.trim(), windowsHost),
      );
    // Git writes a relative commondir, which container git follows itself.
    const common = yield* read("commondir");
    if (common === null || host.isAbsolute(common) || host.resolve(gitDir, common) !== commonDir) return null;
    if (!(yield* fileSystem.stat(host.join(commonDir, "HEAD"))).isFile) return null;
    if (yield* isInsideRepository(host, commonDir, fileSystem)) return null;

    const recorded = yield* read("gitdir");
    if (recorded === null) return null;
    // Compare the text. A container can put a link to this app in a folder another repository records.
    const recordedPath = host.resolve(gitDir, recorded);
    const rootGitFiles = [appRoot, givenRoot].map((root) => host.join(root, ".git"));
    if (!rootGitFiles.some((gitFile) => host.relative(gitFile, recordedPath) === "")) {
      // Only the disk knows whether a spelling that differs in case or normalization is the same folder.
      const respelled = rootGitFiles.some((gitFile) => foldPath(gitFile) === foldPath(recordedPath));
      const recordedRoot = respelled
        ? yield* physical(host.dirname(recordedPath)).pipe(Effect.catch(() => Effect.succeed(null)))
        : null;
      if (recordedRoot !== appRoot) return { listed: false, commonDir };
    }
    return {
      listed: true,
      directories: {
        commonDir,
        containerCommonDir,
        gitFileContent: windowsDrivePath.test(gitPath) ? `gitdir: ${containerWorktree}\n` : null,
      },
    };
  },
  Effect.catch(() => Effect.succeed(null)),
);

export const readGitDirectories = (
  path: string,
  target: string,
  fileSystem: Context.Service.Shape<typeof FileSystem> | undefined,
  physicalPath = nativePhysicalPath,
): Effect.Effect<GitDirectories | null> =>
  Effect.map(readWorktree(path, target, fileSystem, physicalPath), (worktree) =>
    worktree?.listed === true ? worktree.directories : null,
  );

/** Containers of a worktree its repository lists elsewhere get no Git mounts, so git fails in them. */
export const unlistedWorktreeWarnings = Effect.fnUntraced(function* (
  plan: Pick<AppPlanBase, "id" | "services">,
  fileSystem: Context.Service.Shape<typeof FileSystem>,
): Effect.fn.Return<readonly LandoCommandWarning[]> {
  const folders = new Map<string, string>();
  for (const service of Object.values(plan.services)) {
    const mount = serviceAppMount(service);
    if (mount !== undefined && containerSeesGit(mount, mount.realization === "accelerated"))
      folders.set(mount.source, mount.target);
  }
  const warnings: LandoCommandWarning[] = [];
  for (const [folder, target] of folders) {
    const worktree = yield* readWorktree(`${folder}/.git`, target, fileSystem, nativePhysicalPath);
    if (worktree?.listed !== false) continue;
    warnings.push({
      code: "LANDO_GIT_WORKTREE_UNLISTED",
      message: `Git won't work in this app's containers: ${folder} is a worktree of ${worktree.commonDir}, which lists it in a different folder.`,
      remediation: `If that is the right repository and you moved the folder, run \`git worktree repair\` in ${folder} on your computer, then run \`lando start\` again.`,
      context: { app: String(plan.id), folder, repository: worktree.commonDir },
    });
  }
  return warnings;
});

/** Sync leaves `.git` out unless the author includes it; without it the container has no gitfile to follow. */
export const containerSeesGit = (appMount: BindMountPlan, accelerated: boolean): boolean =>
  !accelerated || appMount.includes?.includes(".git") === true;

export const sameGitDirectories = (left: GitDirectories | null, right: GitDirectories | null): boolean =>
  left === null || right === null
    ? left === right
    : left.commonDir === right.commonDir &&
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
  const { commonDir, containerCommonDir, gitFileContent } = directories;
  const target = parseContainerDestination(containerCommonDir);
  // An authored mount or storage at the destination always wins over derived Git support.
  const binds: readonly MountPlan[] =
    !target.ok || service.mounts.some((mount) => mount.target === target.value)
      ? []
      : [
          {
            type: "bind",
            origin: "derived",
            source: commonDir,
            target: target.value,
            readOnly: appMount.readOnly,
            createHostPath: false,
            realization: "passthrough",
          },
        ];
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
