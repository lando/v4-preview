import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { isObjectId, removeNewline, worktreeGit } from "./worktree-repository.ts";

const statusArgs = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"];

export const gitHeadInfo = Effect.fnUntraced(
  function* (root: string) {
    const runner = yield* ProcessRunner;
    const git = worktreeGit(runner, root);
    const head = removeNewline(yield* git.checked(["rev-parse", "--verify", "HEAD^{commit}"]));
    if (!isObjectId(head)) return undefined;
    const ref = yield* git.run(["symbolic-ref", "--quiet", "HEAD"]);
    if (ref.exitCode !== 0 && ref.exitCode !== 1) return undefined;
    const branch = ref.exitCode === 0 ? removeNewline(ref.stdout).slice("refs/heads/".length) : undefined;
    const status = yield* git.checked(statusArgs, yield* git.inertFilters);
    return { head, ...(branch === undefined ? {} : { branch }), dirty: status !== "" };
  },
  Effect.catch(() => Effect.succeed(undefined)),
);
