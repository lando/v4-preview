import { realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import type { InertGitHost } from "@lando/git/inert-git";
import type { GitRepositoryError } from "@lando/git/repository-error";
import { hiddenWorkspacePaths } from "@lando/git/workspace-repository";
import { createGitPatch, ignoredPatchDestination } from "@lando/git/worktree-patch";
import { type GitWorktreePin, enclosingCheckout, recheckGitWorktreePin } from "@lando/git/worktree-pin";
import { isPathWithin } from "@lando/paths";
import { WorkspaceExportError } from "@lando/sdk/errors";
import type { WorkspaceExport } from "@lando/sdk/schema";
import { Effect, type Scope } from "effect";
import { proveWorktreeLocal } from "../../operations/worktree-local.ts";
import { makeEngineGitHost } from "../../services/git-host.ts";
import { invalidState } from "../admission.ts";
import { workspaceClient } from "../client.ts";
import { failureError } from "../receipts.ts";
import { type TargetWorkspace, openWorkspaceTarget } from "../state.ts";
import { makeWorkspaceTarget } from "../target.ts";
import { publishPatch } from "./export-output.ts";
import { makeLocalWorkspaceCapabilities } from "./lifecycle.ts";
import type { WorkspaceInventory } from "./observe.ts";
import { removalRoot } from "./removal-folder.ts";

const unsafeOutput = () =>
  new WorkspaceExportError({
    reason: "output-unsafe",
    message: "The patch destination must be outside Git metadata.",
    remediation: "Choose a new file in an existing directory outside the checkout.",
  });

/** The folder of a workspace, and the hidden ones where a create or a removal can leave it. */
const workspacePaths = (workspace: TargetWorkspace) => {
  const path = removalRoot(workspace);
  return [path, ...Object.values(hiddenWorkspacePaths({ path, token: workspace.id }))];
};

const destination = Effect.fnUntraced(function* ({
  host,
  project,
  target,
  output,
}: {
  readonly host: InertGitHost;
  readonly project: GitWorktreePin;
  readonly target: Effect.Success<typeof openWorkspaceTarget>;
  readonly output: string;
}) {
  const parent = yield* Effect.tryPromise({ try: () => realpath(dirname(output)), catch: unsafeOutput });
  const path = join(parent, basename(output));
  if (path.split(sep).includes(".git")) return yield* unsafeOutput();
  const state = yield* target.get;
  for (const workspace of state?.workspaces ?? []) {
    const folder = workspacePaths(workspace).find((folder) => isPathWithin(folder, path));
    if (folder !== undefined)
      return yield* new WorkspaceExportError({
        reason: "output-unsafe",
        message: `The patch destination is in ${folder}, where Lando keeps workspace ${workspace.name} of ${workspace.repository.root}.`,
        remediation: "Choose a new file outside that folder.",
      });
  }
  const root = yield* enclosingCheckout(parent);
  if (root === undefined) return path;
  if (root !== project.root || !(yield* ignoredPatchDestination(host, project, relative(root, path))))
    return yield* new WorkspaceExportError({
      reason: "output-in-source",
      message: "The patch destination is in a Git checkout and is not a verified ignored project path.",
      remediation: "Choose a file outside the checkout or an ignored path in this project.",
    });
  return path;
});

const explainPatchError = (error: GitRepositoryError) => {
  const { reason, paths, message, remediation } = error;
  if (
    reason !== "unrepresentable" &&
    reason !== "base-missing" &&
    reason !== "too-large" &&
    reason !== "unstable"
  )
    return error;
  return new WorkspaceExportError({
    reason,
    remediation,
    message: paths?.length ? `${message} ${paths.map((path) => JSON.stringify(path)).join(", ")}` : message,
  });
};

export type ExportWorkspaceOptions = { readonly output: string; readonly maxBytes: number };

export const exportWorkspace = Effect.fnUntraced(function* (
  projectRoot: string,
  selector: string,
  options: ExportWorkspaceOptions,
  inventory: Effect.Effect<WorkspaceInventory, never, Scope.Scope>,
) {
  const host = yield* makeEngineGitHost();
  const client = yield* workspaceClient(projectRoot);
  const {
    scope,
    info: { workspaceId },
  } = yield* client.lookup(selector);
  const capabilities = yield* makeLocalWorkspaceCapabilities({ host, inventory });
  const target = yield* makeWorkspaceTarget(capabilities);
  const recorded = yield* openWorkspaceTarget;
  return yield* target
    .withUse(
      {
        origin: { origin: "native", surface: "cli", repositoryRoot: projectRoot },
        scope,
        workspaceId,
        kind: "export",
      },
      (workspace) =>
        Effect.gen(function* () {
          const { checkout, repository: project, commit: baseCommit } = workspace;
          if (!checkout) return yield* failureError(invalidState);
          yield* recheckGitWorktreePin(project);
          const findDestination = destination({ host, project, target: recorded, output: options.output });
          const path = yield* findDestination;
          const managed = yield* proveWorktreeLocal(checkout.root);
          const patch = yield* createGitPatch(host, checkout, {
            baseCommit,
            maxBytes: options.maxBytes,
            unchanged: managed === undefined ? [] : [{ path: ".lando.local.yml", sha256: managed.digest }],
          });
          const { bytes, sha256, headCommit } = patch;
          const recheck = Effect.gen(function* () {
            yield* recheckGitWorktreePin(project);
            if ((yield* findDestination) !== path) return yield* unsafeOutput();
            yield* patch.recheck;
          });
          const published = yield* publishPatch({ output: path, source: patch.path, bytes, sha256, recheck });
          const omitted = patch.omitted.map(({ path, kind }) => ({ path, reason: kind }));
          return {
            path,
            baseCommit,
            headCommit,
            bytes: published.bytes,
            sha256: published.sha256,
            omitted,
            complete: omitted.length === 0,
          } satisfies WorkspaceExport;
        }),
    )
    .pipe(Effect.catchTag("GitRepositoryError", (error) => Effect.fail(explainPatchError(error))));
}, Effect.scoped);
