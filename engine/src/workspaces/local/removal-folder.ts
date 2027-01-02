import { lstat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { unpreservedCommits } from "@lando/git/commits";
import { mountedFolders, undeletableFolders } from "@lando/git/folder-deletion";
import type { InertGitHost } from "@lando/git/inert-git";
import { GitRepositoryError } from "@lando/git/repository-error";
import { fetchWorkspaceCommits, workspaceHistoryProblem } from "@lando/git/workspace-fetch";
import { linkedWorktrees, reflogOnlyCommits } from "@lando/git/workspace-removal";
import {
  hiddenWorkspaceFolders,
  inspectWorkspaceFolder,
  locateWorkspaceRepository,
  restoreWorkspaceRepository,
} from "@lando/git/workspace-repository";
import type { GitWorktreePin } from "@lando/git/worktree-pin";
import { shellArg } from "@lando/paths/shell-quote";
import { WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { makeTaskTree, runWithTaskTree } from "@lando/sdk/task-progress";
import { Effect, Ref, type Scope } from "effect";
import { withAppMutationLock } from "../../operations/app-mutation-lock.ts";
import { canonicalStopRoot } from "../../operations/stop-root.ts";
import { isolationSlug, workspaceRef, workspacesFolder } from "../folder.ts";
import type { TargetWorkspace } from "../state.ts";
import { busy, inspectWorkspace } from "./fetch.ts";
import { type WorkspaceInventory, workspaceRuntime } from "./observe.ts";
import {
  type NamedCommit,
  type RemovalRefusal,
  gitIn,
  ignoredEntries,
  judgeRemoval,
  keepFolder,
  listed,
  unbornRefusal,
  unmergedRefusal,
} from "./removal-judgement.ts";
import { workspaceDrained } from "./stop.ts";

type HeldFailure = {
  readonly error: WorkspaceRemoveRefusedError | GitRepositoryError;
  readonly commands: readonly string[];
};

/** What the person agreed to lose, beside the ignored entries that each delivery carries. */
type Approval = {
  readonly volumes: readonly string[];
  /** The question said that Lando could not list the volumes, so the answer covers them all. */
  readonly volumesUnlisted: boolean;
  readonly reflogCommits: readonly string[];
};

/** One attempt at a removal, from its preview to its last step. */
export type Removal = {
  readonly host: InertGitHost;
  readonly inventory: Effect.Effect<WorkspaceInventory, never, Scope.Scope>;
  /** The controller words a stored failure anew, so the command takes text and commands from here. */
  readonly refused: Ref.Ref<HeldFailure | undefined>;
  readonly approved: Ref.Ref<Approval>;
  /** The names of the volumes this attempt deleted, or of none when Lando could not list them. */
  readonly deletedVolumes: Ref.Ref<readonly string[] | "unlisted">;
  /** What the workspace named when all of it was home. */
  readonly named: Ref.Ref<readonly NamedCommit[]>;
  /** "checking": no attempt deleted anything yet, and `destroy` is still making sure that it may. */
  readonly progress: Ref.Ref<"new" | "checking" | "deleting">;
};

export const makeRemoval = Effect.fnUntraced(function* (host: InertGitHost, inventory: Removal["inventory"]) {
  return {
    host,
    inventory,
    refused: yield* Ref.make<HeldFailure | undefined>(undefined),
    approved: yield* Ref.make<Approval>({ volumes: [], volumesUnlisted: false, reflogCommits: [] }),
    deletedVolumes: yield* Ref.make<readonly string[] | "unlisted">([]),
    named: yield* Ref.make<readonly NamedCommit[]>([]),
    progress: yield* Ref.make<"new" | "checking" | "deleting">("new"),
  } satisfies Removal;
});

const hold = <E extends HeldFailure["error"]>({ refused }: Removal, error: E, commands: readonly string[]) =>
  Ref.set(refused, { error, commands }).pipe(Effect.andThen(Effect.fail(error)));

/** Shows one long step of a removal the way the stop and the teardown show theirs. */
export const withRemovalTask = Effect.fnUntraced(function* <A, E, R>(
  { name, id }: TargetWorkspace,
  task: { readonly id: string; readonly tree: string; readonly label: string },
  work: Effect.Effect<A, E, R>,
) {
  const label = `${task.tree} ${name}`;
  const tree = makeTaskTree(yield* EventService, {
    parentId: `workspace-${task.id}-${id}`,
    label,
    children: [{ id: task.id, label: task.label }],
    prefixChildIds: true,
  });
  return yield* runWithTaskTree(tree, () => Effect.andThen(tree.startTask(task.id), work), {
    success: () => `${label} done`,
    failure: `${label} failed`,
    interrupt: `${label} interrupted`,
  });
});

export const refuse = (removal: Removal, { commands, items, ...refusal }: RemovalRefusal) =>
  hold(
    removal,
    new WorkspaceRemoveRefusedError({
      ...refusal,
      ...(items.length === 0 ? {} : { items }),
      remediation: commands.join("\n") || "Run the same command again.",
    }),
    commands,
  );

export const changed = (removal: Removal, { name }: TargetWorkspace) =>
  refuse(removal, {
    reason: "changed",
    message: `Workspace ${name} changed while it was being removed.`,
    items: [],
    commands: [],
  });

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );

const unusedPath = (path: string) =>
  Effect.promise(async () => {
    let unused = path;
    for (let at = 2; await exists(unused); at++) unused = `${path}-${at}`;
    return unused;
  });

export const moveAway = Effect.fnUntraced(function* (path: string) {
  return keepFolder(path, yield* unusedPath(`${path}.kept`)).commands;
});

/** The first link on the way to a recorded folder, which had none when Lando recorded it. */
const firstLink = async (path: string): Promise<string | undefined> => {
  const parent = dirname(path);
  if (parent === path) return undefined;
  return (
    (await firstLink(parent)) ??
    ((await lstat(path).catch(() => undefined))?.isSymbolicLink() ? path : undefined)
  );
};

/** The app root of a workspace, whether or not its folder is still there. */
export const removalRoot = Effect.fnUntraced(function* ({ checkout, repository, name, id }: TargetWorkspace) {
  if (checkout !== undefined) return AbsolutePath.make(checkout.root);
  const parent = yield* canonicalStopRoot(workspacesFolder(repository.root));
  return AbsolutePath.make(join(parent, isolationSlug(name, id)));
});

export type WorkspacePlace = {
  readonly root: AbsolutePath;
  readonly folder:
    | { readonly state: "created"; readonly pin: GitWorktreePin }
    | { readonly state: "absent" | "foreign" };
};

/** Finds the workspace's folder, and first puts it back when a killed removal had moved it. */
export const locateRemoval = Effect.fnUntraced(function* (removal: Removal, workspace: TargetWorkspace) {
  const { host } = removal;
  const { name, checkout } = workspace;
  const root = yield* removalRoot(workspace);
  const replaced = (message: string, commands: readonly string[]) =>
    refuse(removal, { reason: "replaced", message, items: [], commands });
  if (checkout !== undefined) {
    const canonical = yield* canonicalStopRoot(root).pipe(Effect.orElseSucceed(() => undefined));
    const link = canonical === root ? undefined : yield* Effect.promise(() => firstLink(root));
    if (link !== undefined)
      return yield* replaced(
        `${link} is a link now, so the folder of workspace ${name} is not where Lando created it. Lando will not delete what the link leads to.`,
        yield* moveAway(link),
      );
  }
  const place = { path: root, token: workspace.id, ...(checkout === undefined ? {} : { pin: checkout }) };
  if ((yield* hiddenWorkspaceFolders(place)).removal)
    yield* withAppMutationLock({ kind: "user", id: root, root }, restoreWorkspaceRepository(place));
  const folder = yield* locateWorkspaceRepository(host, place);
  if (folder.state === "replaced") {
    if (checkout && (yield* inspectWorkspaceFolder(checkout, workspace.id)) === "unverified") {
      const runtime = yield* workspaceRuntime(yield* removal.inventory, root);
      if ((runtime !== "stopped" && runtime !== "absent") || !(yield* workspaceDrained(root)))
        return yield* refuse(removal, {
          reason: "not-stopped",
          message: `Workspace ${name} is missing its ownership marker. Stop the app before moving its folder.`,
          items: [],
          commands: [`lando workspace:stop ${name}`],
        });
    }
    return yield* replaced(
      `The folder at ${root} is not the one Lando created for workspace ${name}, or its record was changed. Lando will not delete it.`,
      yield* moveAway(root),
    );
  }
  return { root, folder } satisfies WorkspacePlace;
});

/** File systems that someone mounted in the folder, whose files the deletion would reach. */
const refuseMounted = Effect.fnUntraced(function* (
  removal: Removal,
  { name }: TargetWorkspace,
  root: string,
) {
  const folders = yield* mountedFolders(root);
  if (folders.length === 0) return;
  const items = folders.map((folder) => relative(root, folder) || ".");
  return yield* refuse(removal, {
    reason: "not-deletable",
    message: `Another file system is mounted in workspace ${name}: ${listed(items)}. Deleting the folder would delete the files there.`,
    items,
    commands: folders.slice(0, 20).map((folder) => `umount ${shellArg(folder)}`),
  });
});

/** Folders that a container left to another user, which would stop the deletion halfway, and mounts. */
export const refuseUndeletable = Effect.fnUntraced(function* (
  removal: Removal,
  workspace: TargetWorkspace,
  root: string,
) {
  yield* refuseMounted(removal, workspace, root);
  const { name } = workspace;
  const folders = yield* undeletableFolders(root);
  if (folders.length === 0) return;
  const paths = folders
    .slice(0, 20)
    .map((path) => shellArg(path))
    .join(" ");
  const items = folders.map((folder) => relative(root, folder) || ".");
  return yield* refuse(removal, {
    reason: "not-deletable",
    message: `Your user cannot delete these folders in workspace ${name}: ${listed(items)}.`,
    items,
    commands: [
      `sudo chown -R ${process.getuid?.()}:${process.getgid?.()} ${paths}`,
      `chmod -R u+rwX ${paths}`,
    ],
  });
});

const lostHistory: ReadonlySet<GitRepositoryError["reason"]> = new Set([
  "base-missing",
  "commit-missing",
  "incomplete-history",
]);
/** Damage that no second try gets past. */
const lasting: ReadonlySet<GitRepositoryError["reason"]> = new Set([
  ...lostHistory,
  "git-redirected",
  "invalid-bundle",
  "not-a-repository",
  "unrepresentable",
  "unsupported-layout",
]);

/** Turns a Git failure that would come back each time into one with a way out. */
const explainGitFailure = Effect.fnUntraced(function* (
  removal: Removal,
  workspace: TargetWorkspace,
  pin: GitWorktreePin,
  error: GitRepositoryError,
) {
  const { host } = removal;
  const { name, repository } = workspace;
  const { root } = pin;
  yield* refuseUndeletable(removal, workspace, root);
  if (!lasting.has(error.reason)) return yield* error;
  const explained = (message: string, commands: readonly string[]) =>
    hold(removal, new GitRepositoryError({ ...error, message, remediation: commands.join("\n") }), commands);
  if (error.side === "project")
    return yield* explained(`Git could not read all the history of the project. ${error.message}`, [
      `${gitIn(repository.root)} fsck`,
    ]);
  if (lostHistory.has(error.reason)) {
    const problem = yield* workspaceHistoryProblem(host, pin, name).pipe(
      Effect.orElseSucceed(() => ({ kind: "unreadable" }) as const),
    );
    if (problem.kind === "unborn")
      return yield* refuse(removal, unbornRefusal({ name, root }, problem.branch));
    if (problem.kind === "shallow" && problem.remote !== undefined)
      return yield* explained(
        `Workspace ${name} is a shallow Git repository, so its commits cannot be brought home without the older history.`,
        [`${gitIn(root)} fetch --unshallow ${problem.remote}`],
      );
  }
  const { advice, commands } = keepFolder(root, yield* unusedPath(`${root}.kept`));
  return yield* explained(
    `Lando could not save the commits and files of workspace ${name}. ${error.message} Repair that repository if you still need them. ${advice}`,
    commands,
  );
});

/**
 * Reads everything the deletion would lose, and refuses for what neither a commit nor `confirmed` covers.
 * Without `confirmed`, ignored entries pass: the caller still has to ask about them.
 */
export const inspectRemoval = Effect.fnUntraced(function* (
  removal: Removal,
  workspace: TargetWorkspace,
  pin: GitWorktreePin,
  confirmed?: readonly string[],
) {
  const { root } = pin;
  yield* refuseMounted(removal, workspace, root);
  const { inspection, linked } = yield* Effect.all({
    linked: linkedWorktrees(pin),
    inspection: inspectWorkspace(removal.host, pin),
  }).pipe(
    Effect.catchTag("GitRepositoryError", (error) => explainGitFailure(removal, workspace, pin, error)),
  );
  const { entries, repositories } = ignoredEntries(inspection);
  const refusal = judgeRemoval(
    {
      inspection,
      linked,
      sparse: yield* Effect.promise(() => exists(join(pin.gitDir, "info", "sparse-checkout"))),
    },
    {
      name: workspace.name,
      root,
      saved: yield* unusedPath(`${root}.saved`),
      kept: yield* unusedPath(`${root}.kept`),
    },
    confirmed ?? [...entries, ...repositories],
  );
  if (refusal !== undefined) return yield* refuse(removal, refusal);
  return inspection;
});

type Inspection = Effect.Success<ReturnType<typeof inspectRemoval>>;

/** The commits that the reflog alone names and the project does not have. */
export const readLostCommits = Effect.fnUntraced(function* (
  { host }: Removal,
  { repository }: TargetWorkspace,
  pin: GitWorktreePin,
) {
  const commits = yield* reflogOnlyCommits(host, pin);
  // The ref of the workspace's own `HEAD` moves with the next fetch, so it keeps none of them.
  const lost = yield* unpreservedCommits(host, repository, { commits, ref: "" });
  return [...lost];
});

/** The commits the workspace names that no lasting ref of the project keeps. */
export const unkeptCommits = (
  { host }: Removal,
  { repository, name, id }: TargetWorkspace,
  { commits }: Inspection,
) =>
  unpreservedCommits(host, repository, {
    commits: commits.map(({ commit }) => commit),
    ref: workspaceRef(name, id),
  });

/** Answers with what the workspace names once all of it is home. */
export const bringHome = Effect.fnUntraced(function* (
  removal: Removal,
  workspace: TargetWorkspace,
  pin: GitWorktreePin,
  inspection: Inspection,
  confirmed: readonly string[],
) {
  const { host } = removal;
  const { name, id, repository, commit: base } = workspace;
  if ((yield* unkeptCommits(removal, workspace, inspection)).size === 0) return inspection;
  const ref = workspaceRef(name, id);
  const failed = new Map<string, string>();
  const fetchAll = Effect.gen(function* () {
    for (let left = 1; left > 0; ) {
      const fetched = yield* fetchWorkspaceCommits({
        host,
        workspace: pin,
        project: repository,
        ref,
        base,
      }).pipe(
        Effect.catchTag("GitRepositoryError", (error) => explainGitFailure(removal, workspace, pin, error)),
      );
      if (fetched === undefined)
        return yield* busy(name, {
          message: `Other commands kept moving ${ref} while Lando fetched into it.`,
        });
      for (const { commit, reason } of fetched.failed) failed.set(commit, reason);
      left = fetched.left;
    }
  });
  yield* withRemovalTask(
    workspace,
    { id: "fetch", tree: "Save the commits of", label: "Bring commits home" },
    fetchAll,
  );
  if ((yield* unkeptCommits(removal, workspace, inspection)).size === 0) return inspection;
  // The fetch read the names itself, so one that moved since the inspection shows only now.
  const now = yield* inspectRemoval(removal, workspace, pin, confirmed);
  const unkept = yield* unkeptCommits(removal, workspace, now);
  if (unkept.size === 0) return now;
  const refused = new Map([...failed].filter(([commit]) => unkept.has(commit)));
  if (refused.size === 0) return yield* changed(removal, workspace);
  return yield* refuse(
    removal,
    unmergedRefusal(
      { name, root: pin.root, kept: yield* unusedPath(`${pin.root}.kept`) },
      now.commits,
      refused,
    ),
  );
});
