import type { InertGitHost } from "@lando/git/inert-git";
import { GitRepositoryError, repositoryError } from "@lando/git/repository-error";
import { createWorkspaceRepository, findWorkspaceRepository } from "@lando/git/workspace-repository";
import { type GitWorktreePin, recheckGitWorktreePin } from "@lando/git/worktree-pin";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { WorkspaceRequestError, WorkspaceSourceError } from "@lando/sdk/errors";
import { AbsolutePath, type AppPlan } from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { Effect } from "effect";
import { resolveDesiredAppTargetReadOnlyAtRoot } from "../../landofile/app-resolution.ts";
import { prepareWorktreeLocal } from "../../operations/worktree-local.ts";
import { isolatedWorktreeName } from "../../operations/worktree-request.ts";
import { worktreeIsolation } from "../../planner/worktree-isolation.ts";
import { planExposureGrants } from "../../project-approval/exposure.ts";
import { reusableAccess } from "../../project-approval/workspace-access.ts";
import type { CompletedStep, StepCommand, StepEvidence, WorkspaceCapabilityError } from "../capabilities.ts";
import { isolationSlug, workspaceFolder, workspacesFolder } from "../folder.ts";
import type { TargetWorkspace } from "../state.ts";
import { remediationOr } from "./errors.ts";

/** The project plan `checkout` and the source checks read, without repairing a Landofile transaction. */
export const readProjectPlan = (root: AbsolutePath) =>
  resolveDesiredAppTargetReadOnlyAtRoot(root, "available", "existing");

const notAnApp = (error: { readonly message: string; readonly remediation?: string | undefined }) =>
  new WorkspaceSourceError({
    reason: "not-an-app",
    message: error.message,
    remediation: remediationOr(error, "Fix the project's Landofile, then create the workspace again."),
  });

const planFailure = (error: Effect.Error<ReturnType<typeof readProjectPlan>>): WorkspaceCapabilityError => {
  switch (error._tag) {
    case "HealthcheckTargetUnsupportedError":
    case "HostApprovalRequiredError":
    case "NoProviderInstalledError":
    case "ProviderConfigError":
    case "ProviderUnavailableError":
      return error;
    default:
      return notAnApp(error);
  }
};

/** `<project>.workspaces` may link to a folder elsewhere, but containers can write everything in the project. */
export const linksIntoProject = (folder: string) =>
  new GitRepositoryError({
    reason: "git-failed",
    message: `${folder} is a link into the project, but a workspace needs a folder outside the project.`,
    remediation: `Remove the link at ${folder} or point it to a folder elsewhere, then run the command again.`,
    paths: [folder],
  });

const nameInUse = (message: string, path: string) =>
  new WorkspaceRequestError({
    reason: "name-in-use",
    message: `${message} (${path})`,
    remediation: "Move that folder away on the host, then create the workspace again.",
  });

/** Only a local workspace may use its project's access, so only that one records it. */
const completedCheckout = Effect.fnUntraced(function* (
  { scope }: TargetWorkspace,
  checkout: GitWorktreePin,
  plan: AppPlan,
) {
  // Without a record Lando asks, so access that can't be told apart now is no reason to fail.
  const projectAccess =
    scope.offer === undefined
      ? reusableAccess(yield* planExposureGrants(plan).pipe(Effect.orElseSucceed(() => [])))
      : [];
  return {
    step: "checkout",
    checkout,
    ...(projectAccess.length === 0 ? {} : { projectAccess }),
  } satisfies CompletedStep;
});

export const performCheckout = Effect.fnUntraced(function* (
  host: InertGitHost,
  command: StepCommand<"checkout">,
) {
  const { workspace, intent } = command;
  if (intent.method !== "create") return yield* Effect.die(new Error("Checkout requires a create request."));
  const projectRoot = AbsolutePath.make(workspace.repository.root);
  const { plan } = yield* readProjectPlan(projectRoot).pipe(mapFailures(planFailure));
  const slug = isolationSlug(workspace.name, workspace.id);
  const data = {
    name: isolatedWorktreeName(plan.slug, slug),
    "x-lando-worktree": { ...worktreeIsolation(plan, slug), workspace: workspace.id },
  };
  const path = workspaceFolder(workspace.repository.root, workspace.name, workspace.id);
  const parent = workspacesFolder(workspace.repository.root);
  yield* (yield* FileSystem)
    .mkdir(parent)
    .pipe(
      mapFailures((error) =>
        repositoryError("git-failed", `Could not create ${parent}: ${error.message}`, [parent]),
      ),
    );
  const checkout = yield* createWorkspaceRepository({
    host,
    source: workspace.repository,
    path,
    token: workspace.id,
    branch: intent.name,
    commit: intent.commit,
    exclude: [".lando.local.yml"],
    prepare: (folder) =>
      prepareWorktreeLocal(AbsolutePath.make(folder), data, { seeding: false }).pipe(
        mapFailures((error) => repositoryError("git-failed", error.message)),
      ),
  }).pipe(
    mapFailures((error) => {
      if (!(error instanceof GitRepositoryError) || error.reason !== "path-conflict") return error;
      const conflict = error.paths?.[0] ?? path;
      return isPathWithin(projectRoot, conflict)
        ? linksIntoProject(parent)
        : nameInUse(error.message, conflict);
    }),
  );
  return yield* completedCheckout(workspace, checkout, plan);
});

export const checkoutEvidence = Effect.fnUntraced(function* (
  host: InertGitHost,
  command: StepCommand<"checkout">,
) {
  const { workspace, entry } = command;
  const path = workspaceFolder(workspace.repository.root, workspace.name, workspace.id);
  const found = yield* findWorkspaceRepository(host, { path, token: entry.token });
  switch (found.state) {
    case "created": {
      const { pin } = found;
      return {
        outcome: "complete",
        completed: yield* recheckGitWorktreePin(workspace.repository).pipe(
          Effect.andThen(readProjectPlan(AbsolutePath.make(workspace.repository.root))),
          Effect.flatMap(({ plan }) => completedCheckout(workspace, pin, plan)),
          Effect.orElseSucceed(() => ({ step: "checkout" as const, checkout: pin })),
        ),
      } satisfies StepEvidence;
    }
    case "absent":
      return { outcome: "not-applied" } satisfies StepEvidence;
    case "foreign":
      return yield* nameInUse("Another folder is at the workspace's path.", path);
    default:
      return found satisfies never;
  }
});
