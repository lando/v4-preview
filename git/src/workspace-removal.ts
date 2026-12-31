import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isErrnoCode } from "@lando/sdk/errno";
import { Effect } from "effect";
import { type InertGitHost, gitFs, gitOutput, oid, optionalStat } from "./inert-git.ts";
import { namedCommits } from "./named-commits.ts";
import { type GitWorktreePin, pinnedGit } from "./worktree-pin.ts";

const names = (folder: string) =>
  readdir(folder).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT")) return [];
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

/** What deleting a workspace loses although no branch, tag, stash or file names it. */
export const unnamedWork = (host: InertGitHost, pin: GitWorktreePin) =>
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
      const lfs = yield* gitFs(
        () => names(join(pin.commonDir, "lfs", "objects")),
        "Could not check for Git LFS content.",
      );
      return { reflogCommits: commits.split("\n").filter(oid), lfsContent: lfs.length > 0 };
    }),
  );
