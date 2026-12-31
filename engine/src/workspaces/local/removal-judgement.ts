import { join } from "node:path";
import type { linkedWorktrees } from "@lando/git/workspace-removal";
import type { inspectGitWorktree } from "@lando/git/worktree-inspection";
import { shellArg } from "@lando/paths/shell-quote";
import type { WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import type { Effect } from "effect";

export type RemovalFacts = {
  readonly inspection: Effect.Success<ReturnType<typeof inspectGitWorktree>>;
  readonly linked: Effect.Success<ReturnType<typeof linkedWorktrees>>;
  /** Git was told which folders to write, and `git add` skips the others. */
  readonly sparse: boolean;
};

export type RemovalPlace = {
  readonly name: string;
  readonly root: string;
  /** A folder that does not exist yet, for what Git cannot commit. */
  readonly saved: string;
  /** A folder that does not exist yet, for the whole workspace. */
  readonly kept: string;
};

type WorkspaceFolder = Pick<RemovalPlace, "name" | "root">;

export type RemovalRefusal = {
  readonly reason: WorkspaceRemoveRefusedError["reason"];
  readonly message: string;
  readonly items: readonly string[];
  /** What to run, in this order, before the same removal can go on. */
  readonly commands: readonly string[];
};

export type NamedCommit = { readonly name: string; readonly commit: string };

// What `fetchWorkspaceCommits` answers when the project, not the workspace, is in the way.
const refTaken = "Delete that ref in the project";
const projectDamaged = "The project has lost";

const stashIndex = (name: string) => Number(/^stash@\{(\d+)\}$/u.exec(name)?.[1] ?? -1);

const managedLocal = ".lando.local.yml";

/** A command line has a limited length. The next run names the files that are left. */
const pathsPerCommand = 20;

const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

const outermost = (paths: readonly string[]) =>
  paths.filter((path) => !paths.some((other) => other !== path && within(path, other)));

const ignoredRepositories = ({ ignored, nestedRepositories }: RemovalFacts["inspection"]) =>
  nestedRepositories.filter((path) => ignored.some((entry) => within(path, entry)));

/** What a "yes" can cover: ignored entries, and the Git repositories inside them. */
export const ignoredEntries = (inspection: RemovalFacts["inspection"]) => ({
  entries: inspection.ignored.filter((entry) => entry !== managedLocal),
  repositories: ignoredRepositories(inspection),
});

/** What a refusal says about its commands, and the Git paths that they name. */
type Repair = {
  readonly advice?: string;
  readonly paths?: readonly string[];
};

/** Moves the folder away for good: the person keeps it, and the removal goes on without it. */
export const keepFolder = (root: string, kept: string) => ({
  advice:
    "The command below moves the workspace's folder away, so that you keep it and only the rest is removed.",
  commands: [`mv ${shellArg(root)} ${shellArg(kept)}`],
});

/** `displayGitPath` puts a name that is not plain text in quotes, which is not the name of the file any more. */
const isQuoted = (path: string) => path.startsWith('"');

export const listed = (names: readonly string[], shown = 3) =>
  names.length <= shown
    ? names.join(", ")
    : `${names.slice(0, shown).join(", ")} and ${names.length - shown} more`;

/** Destroys an app from inside its folder. Without `--yes`, a `cd` that failed cannot cost another app its data. */
export const destroyInside = (root: string, projectRoot: string, flags = "") => ({
  advice:
    "Run the commands below one at a time: `lando destroy` destroys the app of the folder you are in, so make sure first that `cd` worked.",
  commands: [`cd ${shellArg(root)}`, `lando destroy${flags}`, `cd ${shellArg(projectRoot)}`],
});

export const gitIn = (root: string) => `git -C ${shellArg(root)}`;

const abortOperation = (git: string, operation: string, uncommitted: boolean) => {
  if (operation !== "bisect") return [`${git} ${operation} --abort`];
  return [...(uncommitted ? [`${git} stash push --include-untracked`] : []), `${git} bisect reset`];
};

/** `HEAD` names a branch without a commit, so there is nothing to compare the files with yet. */
export const unbornRefusal = ({ name, root }: WorkspaceFolder, branch: string): RemovalRefusal => ({
  reason: "dirty",
  message: `Workspace ${name} is on a branch that has no commit yet (${branch}).`,
  items: [],
  commands: [`${gitIn(root)} add -A`, `${gitIn(root)} commit --allow-empty -m 'work in progress'`],
});

const sentence = (text: string) => (/[.!?]$/u.test(text) ? text : `${text}.`);

/** Says how to let go of commits that no fetch can bring, one name at a time. */
export const unmergedRefusal = (
  { name, root }: WorkspaceFolder,
  project: { readonly root: string; readonly ref: string },
  commits: readonly NamedCommit[],
  /** Why each of the commits that stay behind could not come. */
  failed: ReadonlyMap<string, string>,
): RemovalRefusal => {
  const left = commits.filter(({ commit }) => failed.has(commit));
  const reasons = left.slice(0, 3).map((item) => `${item.name}: ${sentence(failed.get(item.commit) ?? "")}`);
  const text = `Some commits of workspace ${name} cannot be brought into the project. ${reasons.join(" ")}`;
  const items = left.map((item) => item.name);
  const inProject = `${gitIn(project.root)}`;
  const taken = left.filter(({ commit }) => failed.get(commit)?.includes(refTaken));
  if (taken.length > 0)
    return {
      reason: "unmerged",
      message: text,
      items,
      commands: taken.map(
        ({ commit }) => `${inProject} update-ref -d ${shellArg(`${project.ref}.${commit}`)}`,
      ),
    };
  if (left.every(({ commit }) => failed.get(commit)?.startsWith(projectDamaged)))
    return { reason: "unmerged", message: text, items, commands: [`${inProject} fsck`] };
  const newestStash = commits.find((item) => item.name === "stash@{0}");
  const deleteName = (item: string) => {
    if (item.startsWith("stash@")) return `reflog delete --updateref --rewrite ${shellArg(`refs/${item}`)}`;
    if (item === "refs/stash" && newestStash !== undefined && !failed.has(newestStash.commit))
      return `update-ref refs/stash ${newestStash.commit}`;
    return `update-ref -d ${shellArg(item)}`;
  };
  return {
    reason: "unmerged",
    message: `${text} The commands below delete these names in the workspace, and what only they lead to is lost with it.`,
    items,
    commands: left
      .map((item) => item.name)
      // Deleting a stash renumbers the older ones.
      .sort((a, b) => stashIndex(b) - stashIndex(a))
      .slice(0, pathsPerCommand)
      .map((item) => `${gitIn(root)} ${deleteName(item)}`),
  };
};

export const judgeIgnored = (
  name: string,
  { entries, repositories }: ReturnType<typeof ignoredEntries>,
  confirmed: readonly string[],
): RemovalRefusal | undefined => {
  const unconfirmed = [...new Set([...entries, ...repositories])].filter(
    (entry) => !confirmed.includes(entry),
  );
  return unconfirmed.length === 0
    ? undefined
    : {
        reason: "ignored",
        message: `Workspace ${name} has ignored files that would be deleted: ${listed(unconfirmed)}.`,
        items: unconfirmed,
        commands: [],
      };
};

/** Says why deleting this workspace would lose work, or undefined when a "yes" to `confirmed` covers it all. */
export const judgeRemoval = (
  facts: RemovalFacts,
  place: RemovalPlace,
  confirmed: readonly string[],
): RemovalRefusal | undefined => {
  const judged = findLoss(facts, place, confirmed);
  if (judged === undefined) return undefined;
  const { paths = [], advice, ...refusal } = judged;
  if (!paths.some(isQuoted))
    return { ...refusal, message: [refusal.message, ...(advice === undefined ? [] : [advice])].join(" ") };
  const keep = keepFolder(place.root, place.kept);
  return {
    ...refusal,
    message: `${refusal.message} Git has to quote a name there, so no command can be printed for it. ${keep.advice}`,
    commands: keep.commands,
  };
};

const findLoss = (
  { inspection, linked, sparse }: RemovalFacts,
  { name, root, saved }: RemovalPlace,
  confirmed: readonly string[],
): (RemovalRefusal & Repair) | undefined => {
  const git = gitIn(root);
  const { changed, untracked, operation, submodules, submoduleMetadata } = inspection;
  const paths = (items: readonly string[]) =>
    items
      .slice(0, pathsPerCommand)
      .map((path) => shellArg(path))
      .join(" ");
  const move = (path: string) => {
    const place = path
      .replace(/^\.git\//u, "")
      .replaceAll("/", "-")
      .replace(/-\.git$/u, ".git");
    return `mv ${shellArg(join(root, path))} ${shellArg(join(saved, place))}`;
  };
  const moveAway = (items: readonly string[]) => [
    `mkdir ${shellArg(saved)}`,
    ...items.slice(0, pathsPerCommand).map(move),
  ];
  // Git wants a folder for each submodule, also for one it did not fill.
  const emptySubmodules = (items: readonly string[]) => [
    ...moveAway(items),
    ...items.slice(0, pathsPerCommand).map((path) => `mkdir ${shellArg(join(root, path))}`),
  ];
  const commit = [
    ...(sparse ? [`${git} sparse-checkout disable`] : []),
    `${git} add -A`,
    `${git} commit -m 'work in progress'`,
  ];

  if (linked.length > 0) {
    const elsewhere = linked.filter(({ present }) => present !== true).map((worktree) => worktree.name);
    return {
      reason: "linked-worktree",
      message: `Workspace ${name} has linked Git worktrees: ${listed(linked.map((worktree) => worktree.name))}. Commit their work to a branch first, because they stop working without this workspace.${
        elsewhere.length === 0
          ? ""
          : ` This computer has no folder for ${listed(elsewhere)}. If a container made it, save its work there.`
      }`,
      items: linked.map((worktree) => worktree.name),
      commands: [
        ...linked.flatMap(({ path, present, locked }) =>
          path === undefined
            ? []
            : [
                ...(locked ? [`${git} worktree unlock ${shellArg(path)}`] : []),
                ...(present === true ? [`${git} worktree remove ${shellArg(path)}`] : []),
              ],
        ),
        ...(elsewhere.length === 0 ? [] : [`${git} worktree prune`]),
      ],
    };
  }

  const populated = outermost(
    submodules.flatMap(({ path, state }) => (state === "clean" || state === "changed" ? [path] : [])),
  );
  if (populated.length > 0 || submoduleMetadata.length > 0) {
    const items = populated.length > 0 ? populated : submoduleMetadata.map((path) => `.git/modules/${path}`);
    return {
      reason: "submodule",
      message: `Workspace ${name} has submodules with their own Git data: ${listed(items)}. Push the commits you made there first.`,
      advice: "The commands below move that data out of the workspace.",
      paths: populated,
      items,
      commands: [
        ...emptySubmodules(populated),
        ...(populated.length <= pathsPerCommand && submoduleMetadata.length > 0
          ? [move(".git/modules")]
          : []),
      ],
    };
  }

  if (operation !== undefined)
    return {
      reason: "dirty",
      message: `Workspace ${name} has an unfinished git ${operation}. Finish it there to keep its result. ${
        operation === "bisect"
          ? "The command below ends it."
          : "The command below undoes it, with every change made since it began."
      }`,
      items: changed,
      commands: abortOperation(git, operation, changed.length > 0 || untracked.length > 0),
    };

  const [blocked] = inspection.blockedFilters.filter(({ filter }) => filter !== "lfs");
  if (blocked !== undefined) {
    const { filter } = blocked;
    const items = inspection.blockedFilters.filter((file) => file.filter === filter).map(({ path }) => path);
    const off = ["smudge=", "process=", "required=false"]
      .map((setting) => `-c ${shellArg(`filter.${filter}.${setting}`)}`)
      .join(" ");
    return {
      reason: "dirty",
      message: `Workspace ${name} has files stored through the Git filter ${filter}, which Lando never runs, so it cannot tell whether they hold changes: ${listed(items)}. If you edited them, commit them first.`,
      advice: "The commands below discard edits that are not committed.",
      paths: items,
      items,
      commands: [
        `${git} rm --quiet --cached -f -- ${paths(items)}`,
        `${git} ${off} checkout HEAD -- ${paths(items)}`,
      ],
    };
  }

  const { flagged } = inspection;
  if (flagged.length > 0)
    return {
      reason: "dirty",
      message: `Workspace ${name} has changed files that an index flag hides from Git: ${listed(flagged)}.`,
      paths: flagged,
      items: flagged,
      commands: [
        `${git} update-index --no-assume-unchanged -- ${paths(flagged)}`,
        `${git} update-index --no-skip-worktree -- ${paths(flagged)}`,
        ...commit,
      ],
    };

  const coveredRepositories = ignoredRepositories(inspection);
  const repositories = outermost([
    // Of a repository in a folder with tracked files, only `.git` is untracked.
    ...untracked.filter((path) => path.endsWith("/.git")),
    ...inspection.nestedRepositories.filter(
      (path) => !coveredRepositories.includes(path) && !untracked.includes(`${path}/.git`),
    ),
  ]);
  if (repositories.length > 0)
    return {
      reason: "untracked",
      message: `Workspace ${name} has Git repositories of their own inside it: ${listed(repositories)}.`,
      advice: "The commands below move them out of the workspace.",
      paths: repositories,
      items: repositories,
      commands: moveAway(repositories),
    };

  const filled = submodules.filter(
    ({ path, state }) => state === "unpopulated" && untracked.some((file) => within(file, path)),
  );
  if (filled.length > 0)
    return {
      reason: "untracked",
      message: `Workspace ${name} has files in the folder of a submodule that was never checked out: ${listed(filled.map(({ path }) => path))}.`,
      advice: "The commands below move them out of the workspace.",
      paths: filled.map(({ path }) => path),
      items: untracked.filter((file) => filled.some(({ path }) => within(file, path))),
      commands: emptySubmodules(filled.map(({ path }) => path)),
    };

  if ([...inspection.ignored, ...untracked].includes(managedLocal))
    return {
      reason: "untracked",
      message: `Lando wrote ${managedLocal} in workspace ${name}, and it was changed since. The commands below move it out of the workspace.`,
      items: [managedLocal],
      commands: moveAway([managedLocal]),
    };

  if (changed.length > 0 || untracked.length > 0) {
    const [reason, what, items] =
      changed.length > 0
        ? (["dirty", "uncommitted changes", [...changed, ...untracked]] as const)
        : (["untracked", "files that Git does not track", untracked] as const);
    return {
      reason,
      message: `Workspace ${name} has ${what}: ${listed(items)}.`,
      items,
      commands: commit,
    };
  }

  return judgeIgnored(name, ignoredEntries(inspection), confirmed);
};
