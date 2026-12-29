import { posix, win32 } from "node:path";

import { readLinkedWorktree } from "@lando/git/linked-worktree";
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
import { type Context, Effect, Schema } from "effect";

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

type ListedWorktree =
  | { readonly listed: true; readonly directories: GitDirectories }
  /** Everything matches except that the repository records this worktree somewhere else. */
  | { readonly listed: false; readonly commonDir: string };

/** Spellings of one path on a disk that ignores case and Unicode normalization, as on macOS. */
const foldPath = (path: string): string => path.normalize("NFC").toLowerCase();

/** The repository that lists this app root as a worktree, when container git can follow the gitfile to it. */
const readWorktree = Effect.fnUntraced(
  function* (
    path: string,
    target: string,
    fileSystem: Context.Service.Shape<typeof FileSystem> | undefined,
    physicalPath?: (path: string) => string,
  ): Effect.fn.Return<ListedWorktree | null, FileSystemError> {
    if (fileSystem === undefined || !target.startsWith("/")) return null;
    const worktree = yield* readLinkedWorktree(path, fileSystem, physicalPath);
    if (worktree === null) return null;
    const { gitDir, commonDir, gitPath, listed } = worktree;
    const host = windowsDrivePath.test(path) ? win32 : posix;

    const containerGitDir = containerPath(target, gitPath);
    const containerCommonDir = posix.resolve(containerGitDir, "../..");
    const containerWorktree = posix.join(containerCommonDir, "worktrees", host.basename(gitDir));
    // The disk resolved the gitfile's spelling to `gitDir`, so a difference it ignored is the same folder.
    if (foldPath(containerGitDir) !== foldPath(containerWorktree)) return null;
    if (!parseContainerDestination(containerCommonDir).ok) return null;

    if (!listed) return { listed: false, commonDir };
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
  physicalPath?: (path: string) => string,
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
    const worktree = yield* readWorktree(`${folder}/.git`, target, fileSystem);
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
