import { commitContainsPath, hasCompleteCommit } from "@lando/git/commits";
import type { InertGitHost } from "@lando/git/inert-git";
import type { GitRepositoryError } from "@lando/git/repository-error";
import { findWorkspaceRepository, requireCompleteHistory } from "@lando/git/workspace-repository";
import { type GitWorktreePin, pinGitWorktree } from "@lando/git/worktree-pin";
import { WorkspaceSourceError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { SourceProbe } from "../capabilities.ts";
import { workspaceFolder } from "../folder.ts";
import { unavailable } from "../receipts.ts";
import type { TargetWorkspace } from "../state.ts";

export const appPluginsError = (message: string) =>
  new WorkspaceSourceError({
    reason: "app-plugins",
    message,
    remediation: "Remove .lando/plugins from the commit or workspace folder, then run the command again.",
  });

const notMainWorktree = () =>
  new WorkspaceSourceError({
    reason: "not-main-worktree",
    message: "This folder is not the main checkout of its Git repository.",
    remediation: "Run the command in the main checkout of the project.",
  });

export const repository = (host: InertGitHost, root: string) =>
  pinGitWorktree(host, root).pipe(
    Effect.flatMap((pin) =>
      pin.gitDir === pin.commonDir ? Effect.succeed(pin) : Effect.fail(notMainWorktree()),
    ),
  );

export const probeSource = (host: InertGitHost, pin: GitWorktreePin, commit: string) =>
  requireCompleteHistory(host, pin).pipe(
    Effect.andThen(hasCompleteCommit(host, pin, commit)),
    Effect.flatMap(
      (present): Effect.Effect<SourceProbe, GitRepositoryError | WorkspaceSourceError> =>
        present
          ? commitContainsPath(host, pin, commit, ".lando/plugins").pipe(
              Effect.flatMap((contains) =>
                contains
                  ? Effect.fail(
                      appPluginsError(
                        "The selected commit contains .lando/plugins, which a workspace does not allow.",
                      ),
                    )
                  : Effect.succeed({ objects: "present" as const }),
              ),
            )
          : Effect.succeed({ objects: "missing" as const, have: [] }),
    ),
  );

export const quarantine = () => unavailable();

export const workspaceRuntimeRoot = Effect.fnUntraced(function* (
  host: InertGitHost,
  workspace: TargetWorkspace,
) {
  if (workspace.checkout !== undefined) return AbsolutePath.make(workspace.checkout.root);
  const path = workspaceFolder(workspace.repository.root, workspace.name, workspace.id);
  const found = yield* findWorkspaceRepository(host, { path, token: workspace.id });
  return found.state === "created" ? AbsolutePath.make(found.pin.root) : undefined;
});
