import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { commitContainsPath, resolveGitCommit } from "@lando/git/commits";
import type { InertGitHost } from "@lando/git/inert-git";
import { GitRepositoryError } from "@lando/git/repository-error";
import { type GitWorktreePin, pinGitWorktree } from "@lando/git/worktree-pin";
import { gitHeadInfo } from "@lando/git/worktrees";
import { findAppRoot } from "@lando/landofile/discovery";
import { mapFailures } from "@lando/sdk/command-result";
import { CommandInputValidationError, WorkspaceSourceError } from "@lando/sdk/errors";
import type { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { WORKSPACE_NAME_MAX_LENGTH, isWorkspaceName, workspaceFolder } from "../folder.ts";
import { admitTypeScriptLayers } from "./activate.ts";
import { readProjectPlan } from "./checkout.ts";
import { appPluginsError } from "./git.ts";

const invalidName = (name: string) =>
  new CommandInputValidationError({
    target: "apps:workspace:create",
    field: "name",
    kind: "arg",
    reason: "invalid",
    message: `The workspace name ${JSON.stringify(name)} is not valid.`,
    remediation: `Use lowercase letters and digits, with single hyphens only between them, at most ${WORKSPACE_NAME_MAX_LENGTH} characters.`,
  });

export const validateWorkspaceName = (name: string) =>
  isWorkspaceName(name) ? Effect.void : Effect.fail(invalidName(name));

const sourceDirty = () =>
  new WorkspaceSourceError({
    reason: "source-dirty",
    message: "This checkout has uncommitted changes or untracked files. A workspace starts from a commit.",
    remediation: "Commit or stash them, or pass --ref HEAD to use the last commit as it is.",
  });

const sourceUnverified = () =>
  new WorkspaceSourceError({
    reason: "source-dirty",
    message:
      "Lando can't tell whether this checkout has uncommitted changes, for example because it has submodules.",
    remediation: "Pass --ref HEAD to use the last commit as it is, or specify another commit.",
  });

const trackedLocalFile = (path: string) =>
  new CommandInputValidationError({
    target: "apps:workspace:create",
    field: "ref",
    kind: "flag",
    reason: "invalid",
    message: `The selected commit tracks ${path}, which a workspace cannot carry.`,
    remediation: `Choose a commit without ${path}, or remove it from the commit, then create the workspace again.`,
  });

const resolveCommitOrMissing = (host: InertGitHost, pin: GitWorktreePin, ref: string) =>
  resolveGitCommit(host, pin, ref).pipe(
    mapFailures((error) =>
      error instanceof GitRepositoryError && error.reason === "commit-missing"
        ? new WorkspaceSourceError({
            reason: "commit-missing",
            message: error.message,
            remediation: error.remediation,
          })
        : error,
    ),
  );

/** What most file systems allow for one name. */
const NAME_MAX_BYTES = 255;
/** The room left for the ending that a printed command gives the folder when it keeps or saves something. */
const SUFFIX_ROOM = ".saved-99";

/** Refuse a project that `checkout` could put no folder beside, while nothing is stored yet. */
export const requireRoomBeside = Effect.fnUntraced(function* (root: string, name: string) {
  const parent = dirname(root);
  const refuse = (message: string, remediation: string, path: string) =>
    new GitRepositoryError({ reason: "git-failed", message, remediation, paths: [path] });
  if (parent === root)
    return yield* refuse(
      `Lando puts a workspace beside its project, but ${root} is the root of a file system, so nothing can be beside it.`,
      "Move the project into a folder, then create the workspace there.",
      root,
    );
  const withoutName = basename(workspaceFolder(root, "", "ws_00000000"));
  const left = NAME_MAX_BYTES - Buffer.byteLength(`${withoutName}${SUFFIX_ROOM}`);
  if (name.length > left)
    return yield* refuse(
      `The folder of workspace ${name} gets the name of the project's folder and its own, which together are too long for a file system.`,
      left < 1
        ? `Give ${root} a shorter name, then create the workspace again.`
        : `Use a workspace name of at most ${left} characters, or give ${root} a shorter name.`,
      root,
    );
  const usable = yield* Effect.promise(() =>
    access(parent, constants.R_OK | constants.W_OK | constants.X_OK).then(
      () => true,
      () => false,
    ),
  );
  if (!usable)
    return yield* refuse(
      `Lando puts a workspace beside its project, but you cannot both read and write ${parent}.`,
      `Make ${parent} readable and writable for your user, or move the project to a folder of your own, then create the workspace again.`,
      parent,
    );
});

/**
 * Source verification that reads no project configuration: pins the repository, resolves `--ref` or clean
 * `HEAD`, checks tracked local override and `.lando/plugins` rules, and the room beside the project.
 */
export const checkWorkspaceDryRunSource = Effect.fnUntraced(function* (input: {
  readonly host: InertGitHost;
  readonly root: AbsolutePath;
  readonly name: string;
  readonly ref?: string;
}) {
  const { host, root, name, ref } = input;
  const pin = yield* pinGitWorktree(host, root);
  const commit =
    ref === undefined
      ? yield* Effect.gen(function* () {
          const head = yield* gitHeadInfo(host, root);
          if (head === undefined) {
            yield* resolveCommitOrMissing(host, pin, "HEAD");
            return yield* sourceUnverified();
          }
          if (head.dirty) return yield* sourceDirty();
          return head.head;
        })
      : yield* resolveCommitOrMissing(host, pin, ref);
  for (const path of [".lando.local.yml", ".lando.local.ts"])
    if (yield* commitContainsPath(host, pin, commit, path)) return yield* trackedLocalFile(path);
  if (yield* commitContainsPath(host, pin, commit, ".lando/plugins"))
    return yield* appPluginsError(
      "The selected commit contains .lando/plugins, which a workspace does not allow.",
    );
  yield* requireRoomBeside(root, name);
  return { commit };
});

/**
 * The client-side `create` checks after name and location admission. The first failure wins and
 * nothing is stored. Resolves `--ref` or a clean HEAD to the full commit ID to record.
 */
export const checkWorkspaceSource = Effect.fnUntraced(function* (input: {
  readonly host: InertGitHost;
  readonly root: AbsolutePath;
  readonly name: string;
  readonly ref?: string;
}) {
  const { root } = input;
  if ((yield* findAppRoot(root)) !== root)
    return yield* new WorkspaceSourceError({
      reason: "not-an-app",
      message: "The Git checkout is not a Lando app at its root.",
      remediation: "Add a Landofile at the checkout root, then create the workspace again.",
    });
  const { commit } = yield* checkWorkspaceDryRunSource(input);
  yield* admitTypeScriptLayers(root);
  yield* Effect.asVoid(readProjectPlan(root));
  return { commit };
});
