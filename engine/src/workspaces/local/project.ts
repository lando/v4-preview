import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { gitFs } from "@lando/git/inert-git";
import { enclosingCheckout, pinGitWorktree } from "@lando/git/worktree-pin";
import { isPathWithin } from "@lando/paths";
import { WorkspaceSourceError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { makeEngineGitHost } from "../../services/git-host.ts";
import { type TargetWorkspace, openWorkspaceTarget } from "../state.ts";

export type ProjectLocation =
  | {
      readonly kind: "project";
      readonly checkoutRoot: string;
      readonly projectRoot: string;
    }
  | {
      readonly kind: "linked-worktree";
      readonly checkoutRoot: string;
      readonly projectRoot: string;
    }
  | {
      readonly kind: "workspace";
      readonly checkoutRoot: string;
      readonly projectRoot: string;
      readonly row: TargetWorkspace;
    };

const sourceError = (
  reason: "not-a-repository" | "not-main-worktree",
  message: string,
  remediation: string,
) => new WorkspaceSourceError({ reason, message, remediation });

const notARepository = () =>
  sourceError(
    "not-a-repository",
    "This folder is not in a Git repository.",
    "Run this command from inside a Lando project's Git checkout.",
  );

const notMainWorktree = () =>
  sourceError(
    "not-main-worktree",
    "This repository has no main checkout.",
    "Run this command from a project's main Git checkout.",
  );

export const whereAmI = Effect.fnUntraced(function* (cwd: string) {
  const physical = yield* gitFs(
    () => realpath(cwd),
    "The current folder could not be inspected.",
    "not-a-repository",
  );

  const bucket = yield* openWorkspaceTarget;
  const state = yield* bucket.get;
  // Only Lando's own record decides this: containers can write every `.git` inside a workspace folder.
  for (const row of state?.workspaces ?? []) {
    if (row.checkout !== undefined && isPathWithin(row.checkout.root, physical))
      return {
        kind: "workspace",
        checkoutRoot: row.checkout.root,
        projectRoot: row.repository.root,
        row,
      } satisfies ProjectLocation;
  }

  const root = yield* enclosingCheckout(physical);
  if (root === undefined) return yield* notARepository();

  const host = yield* makeEngineGitHost();
  const pin = yield* pinGitWorktree(host, root);
  if (pin.gitDir !== pin.commonDir) {
    if (basename(pin.commonDir) !== ".git") return yield* notMainWorktree();
    const main = dirname(pin.commonDir);
    const mainPin = yield* pinGitWorktree(host, main);
    if (mainPin.gitDir !== mainPin.commonDir || mainPin.root !== main) return yield* notMainWorktree();
    return { kind: "linked-worktree", checkoutRoot: root, projectRoot: main } satisfies ProjectLocation;
  }
  return { kind: "project", checkoutRoot: root, projectRoot: root } satisfies ProjectLocation;
});
