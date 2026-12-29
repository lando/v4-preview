import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { isObjectId, removeNewline, worktreeGit } from "./worktree-repository.ts";

const indexModeArgs = ["--no-literal-pathspecs", "ls-files", "--format=%(objectmode)", "--", ":/"];

export const gitHeadInfo = Effect.fnUntraced(
  function* (root: string) {
    const runner = yield* ProcessRunner;
    const git = worktreeGit(runner, root);
    const head = removeNewline(yield* git.checked(["rev-parse", "--verify", "HEAD^{commit}"]));
    if (!isObjectId(head)) return undefined;
    const ref = yield* git.run(["symbolic-ref", "--quiet", "HEAD"]);
    if (ref.exitCode !== 0 && ref.exitCode !== 1) return undefined;
    const branch = ref.exitCode === 0 ? removeNewline(ref.stdout).slice("refs/heads/".length) : undefined;
    // Only the parent repository's filters are disabled. Compare gitlinks without running status in children.
    const status = yield* git.checked(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=dirty"],
      yield* git.inertFilters,
    );
    const dirty = status !== "";
    // An unchanged gitlink cannot prove its worktree clean, even when the app is in a sibling directory.
    if (!dirty && (yield* git.checked(indexModeArgs)).includes("160000")) return undefined;
    return { head, ...(branch === undefined ? {} : { branch }), dirty };
  },
  Effect.catch(() => Effect.succeed(undefined)),
);
