import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isErrnoCode } from "@lando/sdk/errno";
import { Effect } from "effect";
import { type InertGitHost, gitFs, gitOutput, oid, optionalStat } from "./inert-git.ts";
import { namedCommits } from "./named-commits.ts";
import { type GitWorktreePin, pinnedGit } from "./worktree-pin.ts";

const names = (folder: string) =>
  readdir(folder).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return [];
    throw cause;
  });

/** The checkouts elsewhere that use this repository. Each has its own `HEAD`, index and files. */
export const linkedWorktrees = ({ commonDir }: GitWorktreePin) =>
  gitFs(async () => {
    const records = join(commonDir, "worktrees");
    return Promise.all(
      (await names(records)).sort().map(async (name) => {
        const file = join(records, name, "gitdir");
        const recorded = (await optionalStat(file))?.isFile()
          ? (await readFile(file, "utf8")).trim()
          : undefined;
        return {
          name,
          locked: (await optionalStat(join(records, name, "locked"))) !== undefined,
          ...(recorded === undefined
            ? {}
            : {
                path: dirname(recorded),
                // A container records its own path for a worktree it made, and nothing is there on this host.
                present: (await optionalStat(resolve(records, name, recorded))) !== undefined,
              }),
        };
      }),
    );
  }, "Could not list the worktrees that use the workspace's repository.");

/** The commits that no branch, tag, stash or file names any more, only the reflog. */
export const reflogOnlyCommits = (host: InertGitHost, pin: GitWorktreePin) =>
  Effect.scoped(
    Effect.gen(function* () {
      const repo = yield* pinnedGit(host, pin);
      const named = (yield* namedCommits(repo)).filter(({ lost }) => lost === undefined);
      const commits = yield* gitOutput(
        repo.refs,
        // Git versions disagree on whether an earlier `--not` also turns the lines of stdin around.
        ["rev-list", "--ignore-missing", "--reflog", "--stdin", "--not", "--remotes"],
        { stdin: named.map(({ commit }) => `^${commit}\n`).join("") },
      );
      return commits.split("\n").filter(oid);
    }),
  );

const namesBelow = async (folder: string, levels: number): Promise<readonly string[]> => {
  const found = await names(folder);
  if (levels === 0) return found;
  return (await Promise.all(found.map((name) => namesBelow(join(folder, name), levels - 1)))).flat();
};

/** The names of the objects in a repository's Git LFS store. A name is the hash of the content. */
const lfsObjects = ({ commonDir }: GitWorktreePin) =>
  gitFs(
    async () => new Set(await namesBelow(join(commonDir, "lfs", "objects"), 2)),
    "Could not check for Git LFS content.",
  );

/**
 * Whether the workspace may hold Git LFS content that the project lacks: commits come home without it. What was
 * only downloaded for the commit it was created from is no loss.
 */
export const leavesLfsContent = Effect.fnUntraced(function* (
  host: InertGitHost,
  input: { readonly workspace: GitWorktreePin; readonly project: GitWorktreePin; readonly base: string },
) {
  const own = yield* lfsObjects(input.workspace);
  if (own.size === 0 || own.isSubsetOf(yield* lfsObjects(input.project))) return false;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const repo = yield* pinnedGit(host, input.workspace);
      const named = (yield* namedCommits(repo)).filter(({ lost }) => lost === undefined);
      const first = yield* gitOutput(
        repo.refs,
        ["rev-list", "--max-count=1", "--ignore-missing", "--stdin"],
        { stdin: [...named.map(({ commit }) => commit), `^${input.base}`, ""].join("\n") },
      );
      return first !== "";
    }),
  );
});
