import { join } from "node:path";
import type { WorktreePreflight } from "@lando/git/worktrees";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { AppWorktreeError, LandofileFormConflictError } from "@lando/sdk/errors";

export const missingWorktreeLandofile = (path: string) =>
  new AppWorktreeError({
    reason: "missing-landofile",
    path,
    message: "The selected revision or worktree has no Landofile at its root.",
    remediation: "Commit the app's Landofile or choose a ref or linked checkout that contains it.",
  });

const landofiles = landofileLayerPaths("").flatMap(({ yamlPath, typescriptPath }) => [
  yamlPath,
  typescriptPath,
]);

/** Inspect the tree without reading settings or evaluating TypeScript. Recheck the actual checkout later. */
export const worktreeCheckoutPreflight = (
  path: string,
): WorktreePreflight<AppWorktreeError | LandofileFormConflictError> => ({
  paths: landofiles,
  check: (tracked) => {
    if (tracked.has(".lando.local.ts"))
      return new LandofileFormConflictError({
        layer: "local",
        yamlPath: join(path, ".lando.local.yml"),
        typescriptPath: join(path, ".lando.local.ts"),
        message: "The selected commit contains .lando.local.ts, which conflicts with the worktree override.",
        remediation:
          "Choose a commit without .lando.local.ts or adopt a checkout after moving that file aside.",
      });
    if (tracked.has(".lando.local.yml"))
      return new AppWorktreeError({
        reason: "local-file-conflict",
        path: join(path, ".lando.local.yml"),
        message: "The selected commit already contains .lando.local.yml.",
        remediation:
          "Choose a commit without .lando.local.yml or adopt a checkout after moving that file aside.",
      });
    if (![...tracked.values()].includes("file")) return missingWorktreeLandofile(path);
    return undefined;
  },
});

export const adoptionRequired = (path: string, seeding: boolean) =>
  new AppWorktreeError({
    reason: "adoption-required",
    path,
    message: `A linked Git worktree already exists at ${JSON.stringify(path)}.`,
    remediation:
      "Check the branch and path with `lando worktree:list`. To use this checkout, run `lando worktree:create <name> --adopt --path <dir>` without --branch or --from-ref. " +
      (seeding
        ? "Only request a seed for a fresh, unconfigured worktree."
        : "If only startup failed, fix the reported problem and run `lando start` in the worktree or add --start and the original --profile flags when adopting."),
  });
