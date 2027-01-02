import { constants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { commitContainsPath, resolveGitCommit } from "@lando/git/commits";
import type { InertGitHost } from "@lando/git/inert-git";
import { GitRepositoryError } from "@lando/git/repository-error";
import { type GitWorktreePin, pinGitWorktree } from "@lando/git/worktree-pin";
import { gitHeadInfo } from "@lando/git/worktrees";
import { findAppRoot } from "@lando/landofile/discovery";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { CommandInputValidationError, WorkspaceSourceError, errnoCode } from "@lando/sdk/errors";
import type { AbsolutePath } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { normalizeWorktreeSlug } from "../../operations/worktree-request.ts";
import { workspacesFolder } from "../folder.ts";
import { WorkspaceSlug } from "../intent.ts";
import { admitTypeScriptLayers } from "./activate.ts";
import { linksIntoProject, readProjectPlan } from "./checkout.ts";
import { appPluginsError } from "./git.ts";

const invalidName = (name: string) =>
  new CommandInputValidationError({
    target: "apps:workspace:create",
    field: "name",
    kind: "arg",
    reason: "invalid",
    message: `The workspace name ${JSON.stringify(name)} is not valid.`,
    remediation:
      "Use lowercase letters and digits, with single hyphens only between them, at most 46 characters.",
  });

export const validateWorkspaceName = (name: string) => {
  const slug = `${name}-00000000`;
  return Schema.is(WorkspaceSlug)(name) && normalizeWorktreeSlug(slug) === slug
    ? Effect.void
    : Effect.fail(invalidName(name));
};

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

const writeRefusal = (path: string) =>
  access(path, constants.W_OK).then(
    () => undefined,
    (cause: unknown) => errnoCode(cause) ?? "unknown",
  );

const inspectDestination = async (root: string, folder: string) => {
  try {
    if (!(await stat(folder)).isDirectory()) return "file";
    return isPathWithin(root, await realpath(folder)) ? "inside-project" : "folder";
  } catch (error) {
    if (["EACCES", "EPERM"].includes(errnoCode(error) ?? "")) return "unreadable";
    return lstat(folder).then(
      (entry) => (entry.isSymbolicLink() ? "broken-link" : "unreadable"),
      () => (errnoCode(error) === "ENOENT" ? "missing" : "unreadable"),
    );
  }
};

/** Refuse a workspaces folder that `checkout` could not use, while nothing is stored yet. */
const requireWritableFolder = Effect.fnUntraced(function* (root: string) {
  const folder = workspacesFolder(root);
  const refuse = (message: string, remediation: string, path = folder) =>
    new GitRepositoryError({ reason: "git-failed", message, remediation, paths: [path] });
  const destination = yield* Effect.promise(() => inspectDestination(root, folder));
  switch (destination) {
    case "file":
      return yield* refuse(
        `${folder} is a file, but Lando keeps this project's workspaces in a folder there.`,
        `Move or rename ${folder}, then create the workspace again.`,
      );
    case "broken-link":
      return yield* refuse(
        `${folder} is a link that doesn't lead to a folder.`,
        "Bring back the folder it links to, or remove the link, then create the workspace again.",
      );
    case "inside-project":
      return yield* linksIntoProject(folder);
    case "folder":
    case "missing":
    case "unreadable": {
      const path = destination === "missing" ? dirname(root) : folder;
      if (destination === "unreadable" || (yield* Effect.promise(() => writeRefusal(path))) !== undefined)
        return yield* refuse(
          `Lando puts this project's workspaces in ${folder}, but you cannot write to ${path}.`,
          `Make ${path} writable for your user, then create the workspace again.`,
          path,
        );
      return;
    }
    default:
      return destination satisfies never;
  }
});

/**
 * Git-only source verification: pins the repository, resolves `--ref` or clean `HEAD`, and checks
 * tracked local override and `.lando/plugins` rules without reading any project configuration.
 */
export const checkWorkspaceDryRunSource = Effect.fnUntraced(function* (input: {
  readonly host: InertGitHost;
  readonly root: AbsolutePath;
  readonly ref?: string;
}) {
  const { host, root, ref } = input;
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
  return { commit };
});

/**
 * The client-side `create` checks after name and location admission. The first failure wins and
 * nothing is stored. Resolves `--ref` or a clean HEAD to the full commit ID to record.
 */
export const checkWorkspaceSource = Effect.fnUntraced(function* (input: {
  readonly host: InertGitHost;
  readonly root: AbsolutePath;
  readonly ref?: string;
}) {
  const { host, root, ref } = input;
  if ((yield* findAppRoot(root)) !== root)
    return yield* new WorkspaceSourceError({
      reason: "not-an-app",
      message: "The Git checkout is not a Lando app at its root.",
      remediation: "Add a Landofile at the checkout root, then create the workspace again.",
    });
  const { commit } = yield* checkWorkspaceDryRunSource({
    host,
    root,
    ...(ref === undefined ? {} : { ref }),
  });
  yield* requireWritableFolder(root);
  yield* admitTypeScriptLayers(root);
  yield* Effect.asVoid(readProjectPlan(root));
  return { commit };
});
