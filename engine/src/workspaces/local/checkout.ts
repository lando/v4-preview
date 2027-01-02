import type { InertGitHost } from "@lando/git/inert-git";
import { GitRepositoryError, repositoryError } from "@lando/git/repository-error";
import { createWorkspaceRepository, findWorkspaceRepository } from "@lando/git/workspace-repository";
import { type GitWorktreePin, recheckGitWorktreePin } from "@lando/git/worktree-pin";
import { mapFailures } from "@lando/sdk/command-result";
import { WorkspaceRequestError, WorkspaceSourceError } from "@lando/sdk/errors";
import { AbsolutePath, type AppPlan } from "@lando/sdk/schema";
import { Effect } from "effect";
import { resolveDesiredAppTargetReadOnlyAtRoot } from "../../landofile/app-resolution.ts";
import { prepareWorktreeLocal } from "../../operations/worktree-local.ts";
import { isolatedWorktreeName } from "../../operations/worktree-request.ts";
import { worktreeIsolation } from "../../planner/worktree-isolation.ts";
import { planExposureGrants } from "../../project-approval/exposure.ts";
import { reusableAccess } from "../../project-approval/workspace-access.ts";
import type { CompletedStep, StepCommand, StepEvidence, WorkspaceCapabilityError } from "../capabilities.ts";
import { isolationSlug, workspaceFolder } from "../folder.ts";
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

const nameInUse = (message: string, path: string) =>
  new WorkspaceRequestError({
    reason: "name-in-use",
    message: `${message} (${path})`,
    remediation: "Move that folder or link away on the host, then create the workspace again.",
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
    mapFailures((error) =>
      error instanceof GitRepositoryError && error.reason === "path-conflict"
        ? nameInUse(error.message, error.paths?.[0] ?? path)
        : error,
    ),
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
    case "linked":
      return yield* nameInUse(
        "A link is at the workspace's path, and Lando does not use a folder through one, because a `../` path could lead somewhere else from there.",
        path,
      );
    case "foreign":
      return yield* nameInUse("Another folder is at the workspace's path.", path);
    default:
      return found satisfies never;
  }
});
