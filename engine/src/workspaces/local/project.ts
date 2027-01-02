import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { hasCompleteCommit, resolveGitCommit } from "@lando/git/commits";
import { type InertGitHost, gitFs } from "@lando/git/inert-git";
import { enclosingCheckout, pinGitWorktree } from "@lando/git/worktree-pin";
import { gitHeadInfo } from "@lando/git/worktrees";
import { isPathWithin } from "@lando/paths";
import { shellArg } from "@lando/paths/shell-quote";
import { WorkspaceSourceError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { makeEngineGitHost } from "../../services/git-host.ts";
import { workspaceFolder } from "../folder.ts";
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

/** The workspaces folder may be a link, and the pin that records the physical path is not saved yet. */
const unpinnedRoot = ({ repository, name, id }: TargetWorkspace) => {
  const folder = workspaceFolder(repository.root, name, id);
  return Effect.tryPromise(() => realpath(folder)).pipe(Effect.orElseSucceed(() => folder));
};

export const whereAmI = Effect.fnUntraced(function* (
  cwd: string,
  options?: { readonly host?: InertGitHost },
) {
  const physical = yield* gitFs(
    () => realpath(cwd),
    "The current folder could not be inspected.",
    "not-a-repository",
  );

  const bucket = yield* openWorkspaceTarget;
  const state = yield* bucket.get;
  // Only Lando's own record decides this: containers can write every `.git` inside a workspace folder.
  for (const row of state?.workspaces ?? []) {
    const checkoutRoot = row.checkout?.root ?? (yield* unpinnedRoot(row));
    if (isPathWithin(checkoutRoot, physical))
      return {
        kind: "workspace",
        checkoutRoot,
        projectRoot: row.repository.root,
        row,
      } satisfies ProjectLocation;
  }

  const root = yield* enclosingCheckout(physical);
  if (root === undefined) return yield* notARepository();

  const host = options?.host ?? (yield* makeEngineGitHost());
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

const formatDurationFlag = (ms: number): string => {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.ceil(ms / 1_000)}s`;
};

export const refuseCreateLocation = Effect.fnUntraced(function* (
  host: InertGitHost,
  location: Exclude<ProjectLocation, { readonly kind: "project" }>,
  {
    name,
    ref,
    cpus,
    memoryBytes,
    ttlMs,
    waitMs,
    dryRun,
  }: {
    readonly name: string;
    readonly ref?: string;
    readonly cpus?: number;
    readonly memoryBytes?: number;
    readonly ttlMs?: number;
    readonly waitMs?: number;
    readonly dryRun?: boolean;
  },
) {
  const { projectRoot, checkoutRoot } = location;
  const resources = [
    ...(cpus === undefined ? [] : ["--cpus", String(cpus)]),
    ...(memoryBytes === undefined
      ? []
      : [
          "--memory",
          memoryBytes % 1024 ** 3 === 0 ? `${memoryBytes / 1024 ** 3}GiB` : `${memoryBytes / 1024 ** 2}MiB`,
        ]),
    ...(ttlMs === undefined ? [] : ["--ttl", formatDurationFlag(ttlMs)]),
    ...(waitMs === undefined || waitMs === 0 ? [] : ["--wait", formatDurationFlag(waitMs)]),
    ...(dryRun === true ? ["--dry-run"] : []),
  ];
  const advice = (revision: string | undefined) => {
    const command = [
      `lando workspace:create ${shellArg(name)}`,
      ...(revision === undefined
        ? []
        : [revision.startsWith("-") ? `--ref=${shellArg(revision)}` : `--ref ${shellArg(revision)}`]),
      ...resources,
    ].join(" ");
    return `In ${projectRoot}, run \`${command}\`.`;
  };
  const description = "Workspaces are created from the main checkout.";
  const readRef = pinGitWorktree(host, checkoutRoot).pipe(
    Effect.flatMap((pin) => resolveGitCommit(host, pin, ref ?? "HEAD")),
    Effect.orElseSucceed(() => undefined),
  );
  switch (location.kind) {
    case "linked-worktree": {
      const head = yield* gitHeadInfo(host, checkoutRoot);
      const commit = (ref === undefined ? head?.head : undefined) ?? (yield* readRef);
      const note =
        head === undefined
          ? "\nLando could not verify whether this worktree has uncommitted changes."
          : head.dirty
            ? "\nThis worktree has uncommitted changes. They will not be included."
            : "";
      return yield* sourceError(
        "not-main-worktree",
        `This folder is a linked Git worktree of ${projectRoot}. ${description}${note}`,
        advice(commit ?? ref),
      );
    }
    case "workspace": {
      const commit = yield* readRef;
      const present =
        commit === undefined
          ? undefined
          : yield* hasCompleteCommit(host, location.row.repository, commit).pipe(
              Effect.orElseSucceed(() => undefined),
            );
      const note =
        present === false
          ? "\nThe project does not have the selected commit yet."
          : present === undefined
            ? "\nLando could not verify the selected commit in the project."
            : "";
      return yield* sourceError(
        "not-main-worktree",
        `This folder is a workspace of ${projectRoot}. ${description}${note}`,
        advice(present === true ? commit : present === false ? undefined : ref),
      );
    }
  }
});
