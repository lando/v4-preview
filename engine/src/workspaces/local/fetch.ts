import type { InertGitHost } from "@lando/git/inert-git";
import { GitRepositoryError } from "@lando/git/repository-error";
import { fetchWorkspaceCommits, projectNames, workspaceHistoryProblem } from "@lando/git/workspace-fetch";
import { inspectGitWorktree } from "@lando/git/worktree-inspection";
import type { GitWorktreePin } from "@lando/git/worktree-pin";
import { shellArg } from "@lando/paths/shell-quote";
import { mapFailures } from "@lando/sdk/command-result";
import { WorkspaceAdmissionError, WorkspaceRequestError, WorkspaceSourceError } from "@lando/sdk/errors";
import type { WorkspaceFetch } from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { Effect } from "effect";
import { proveWorktreeLocal } from "../../operations/worktree-local.ts";
import { publishCommandWarnings } from "../../services/command-warnings.ts";
import { invalidState } from "../admission.ts";
import { workspaceClient } from "../client.ts";
import { workspaceRef } from "../folder.ts";
import { failureError } from "../receipts.ts";
import type { TargetWorkspace } from "../state.ts";
import type { makeWorkspaceTarget } from "../target.ts";

/** What only the human result shows. */
export type WorkspaceFetchDetails = {
  readonly name: string;
  readonly directory: string;
  /** Branch and tag names the project already uses, which no printed command may create again. */
  readonly takenNames: readonly string[];
  /** `current` when a branch of the project has the fetched `HEAD`. Else whether one has the workspace's name. */
  readonly branch: "absent" | "behind" | "current";
  /** What a stopped workspace holds that is not a commit. */
  readonly uncommitted?: {
    readonly changed: number;
    readonly untracked: number;
    readonly operation?: string;
  };
};

/** Everything in a workspace that is not a commit, except the file Lando wrote there. */
export const inspectWorkspace = Effect.fnUntraced(function* (host: InertGitHost, checkout: GitWorktreePin) {
  const managed = yield* proveWorktreeLocal(checkout.root);
  const unchanged = managed === undefined ? [] : [{ path: ".lando.local.yml", sha256: managed.digest }];
  return yield* inspectGitWorktree(host, checkout, { unchanged });
});

const inspectStopped = Effect.fnUntraced(function* (host: InertGitHost, checkout: GitWorktreePin) {
  const { changed, untracked, ignored, operation } = yield* inspectWorkspace(host, checkout);
  return {
    result: {
      dirty: changed.length > 0 || operation !== undefined,
      omitted: [
        ...untracked.map((path) => ({ path, reason: "untracked" as const })),
        ...ignored.map((path) => ({ path, reason: "ignored" as const })),
      ],
    },
    uncommitted: {
      changed: changed.length,
      untracked: untracked.length,
      ...(operation === undefined ? {} : { operation }),
    },
  };
});

/** Name the way out when `HEAD` could not come. */
const explainHead = Effect.fnUntraced(function* (
  host: InertGitHost,
  workspace: TargetWorkspace & { readonly checkout: GitWorktreePin },
  error: GitRepositoryError,
) {
  const { checkout, name, repository } = workspace;
  const git = `git -C ${shellArg(checkout.root)}`;
  if (error.reason === "invalid-bundle")
    return yield* new GitRepositoryError({
      ...error,
      side: "workspace",
      message: `A commit on the current branch of workspace ${name} cannot be fetched, so its other branches were not fetched either. ${error.message}`,
      remediation: `Rewrite that commit in ${checkout.root}. Or leave it for now: switch the workspace to another branch and run lando workspace:fetch ${name} again, which brings the rest.`,
    });
  if (!["base-missing", "commit-missing", "incomplete-history"].includes(error.reason)) return yield* error;
  const unreadable = (owner: string, root: string) =>
    new GitRepositoryError({
      ...error,
      message: `Git could not read all the history of ${owner}. ${error.message}`,
      remediation: `git -C ${shellArg(root)} fsck`,
    });
  if (error.side === "project") return yield* unreadable("the project", repository.root);
  const problem = yield* workspaceHistoryProblem(host, checkout, name).pipe(
    Effect.catch(() => Effect.fail(error)),
  );
  switch (problem.kind) {
    case "unborn":
      return yield* new WorkspaceSourceError({
        reason: "commit-missing",
        message: `Workspace ${name} is on a branch that has no commit yet (${problem.branch}).`,
        remediation: problem.hasOwnBranch
          ? `${git} switch ${name}`
          : `${git} switch --detach ${workspace.commit}`,
      });
    case "shallow":
      return yield* new WorkspaceSourceError({
        reason: "incomplete-history",
        message: `Workspace ${name} is a shallow Git repository, so its commits cannot be fetched without the older history.`,
        remediation:
          problem.remote === undefined
            ? `Fetch the older history into ${checkout.root} first. It has no usable Git remote to fetch it from.`
            : `${git} fetch --unshallow ${problem.remote}`,
      });
    case "unreadable":
      return yield* unreadable(`workspace ${name}`, checkout.root);
  }
});

export const busy = (name: string, { message, uses }: Pick<WorkspaceAdmissionError, "message" | "uses">) =>
  new WorkspaceAdmissionError({
    reason: "busy",
    message,
    remediation: `lando workspace:status ${name}`,
    ...(uses === undefined ? {} : { uses }),
  });

export const fetchWorkspace = Effect.fnUntraced(function* (input: {
  readonly projectRoot: string;
  readonly selector: string;
  readonly host: InertGitHost;
  readonly target: Effect.Success<ReturnType<typeof makeWorkspaceTarget>>;
}) {
  const { projectRoot, selector, host, target } = input;
  const client = yield* workspaceClient(projectRoot);
  const recorded = yield* client.lookup(selector);
  const { name, workspaceId } = recorded.info;
  const use = {
    origin: { origin: "native", surface: "cli", repositoryRoot: projectRoot },
    scope: recorded.scope,
    workspaceId,
  } as const;
  const fs = yield* FileSystem;

  const fetch = Effect.fnUntraced(function* (workspace: TargetWorkspace) {
    const { checkout, repository: project, commit: base } = workspace;
    if (checkout === undefined || !(yield* fs.exists(checkout.root)))
      return yield* failureError(invalidState);
    const ref = workspaceRef(name, workspaceId);
    const fetched = yield* fetchWorkspaceCommits({ host, workspace: checkout, project, ref, base }).pipe(
      Effect.catchTag("GitRepositoryError", (error) => explainHead(host, { ...workspace, checkout }, error)),
    );
    if (fetched === undefined)
      return yield* busy(name, { message: `Other commands kept moving ${ref} while Lando fetched into it.` });
    yield* client.recordFetch(recorded, fetched.headCommit);
    // The commits are home by now, so a folder that cannot be read must not turn this into a failure.
    const inspected =
      workspace.state === "stopped"
        ? yield* inspectStopped(host, checkout).pipe(
            Effect.catchTag("GitRepositoryError", (error) =>
              publishCommandWarnings([
                {
                  code: "LANDO_WORKSPACE_NOT_INSPECTED",
                  message: `Lando could not check ${checkout.root} for changes that are not committed. ${error.message}`,
                  remediation: `git -C ${shellArg(checkout.root)} status`,
                  context: { workspace: name },
                },
              ]),
            ),
          )
        : undefined;
    const result: WorkspaceFetch = {
      workspaceId,
      projectRoot: project.root,
      baseCommit: base,
      ref,
      ...fetched,
      ...inspected?.result,
    };
    const details: WorkspaceFetchDetails = {
      name,
      directory: checkout.root,
      ...(yield* projectNames(host, project, { name, commit: fetched.headCommit })),
      ...(inspected ? { uncommitted: inspected.uncommitted } : {}),
    };
    return { result, details };
  });

  const notFetchable = Effect.gen(function* () {
    const { workspace } = yield* target.status(use);
    const folder = workspace?.directory;
    const hasFolder = folder !== undefined && (yield* fs.exists(folder));
    return yield* new WorkspaceRequestError({
      reason: "invalid-state",
      message: hasFolder
        ? `Workspace ${name} has an unfinished operation, so its commits cannot be fetched yet.`
        : `Workspace ${name} has no folder to fetch commits from.`,
      remediation: `lando workspace:${hasFolder ? "start" : "remove"} ${name}`,
    });
  });

  return yield* target.withUse({ ...use, kind: "fetch" }, fetch).pipe(
    Effect.catchTag("WorkspaceRequestError", (error) =>
      error.reason === "invalid-state" ? notFetchable : Effect.fail(error),
    ),
    mapFailures((error) =>
      error._tag === "WorkspaceAdmissionError" && error.reason === "busy" ? busy(name, error) : error,
    ),
  );
});
