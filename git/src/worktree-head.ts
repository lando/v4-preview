import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { isObjectId, removeNewline, worktreeGit } from "./worktree-repository.ts";

const indexHasGitlink = Effect.fnUntraced(function* (git: ReturnType<typeof worktreeGit>) {
  const args = (format: string) => ["--no-literal-pathspecs", "ls-files", "-z", format, "--", ":/"];
  // Prefer seven bytes per entry under the private capture limit. Git before 2.38 rejects --format (129).
  const modes = yield* git.run(args("--format=%(objectmode)"));
  if (modes.exitCode === 0) return modes.stdout.includes("160000\0");
  if (modes.exitCode !== 129) return yield* Effect.fail(undefined);
  const entries = yield* git.checked(args("--stage"));
  return entries.split("\0").some((entry) => entry.startsWith("160000 "));
});

export const gitHeadInfo = Effect.fnUntraced(
  function* (root: string) {
    const runner = yield* ProcessRunner;
    const git = worktreeGit(runner, root);
    const head = removeNewline(yield* git.checked(["rev-parse", "--verify", "HEAD^{commit}"]));
    if (!isObjectId(head)) return undefined;
    const ref = yield* git.run(["symbolic-ref", "--quiet", "HEAD"]);
    if (ref.exitCode !== 0 && ref.exitCode !== 1) return undefined;
    const branch = ref.exitCode === 0 ? removeNewline(ref.stdout).slice("refs/heads/".length) : undefined;
    const filters = yield* git.inertFilters;
    // Git before 2.31 ignores GIT_CONFIG_COUNT. Confirm it honored an override before running status.
    const [probe] = filters;
    if (probe !== undefined) {
      const [key, value] = probe;
      const effective = yield* git.checked(["config", "--null", "--show-scope", "--get", key], filters);
      if (effective !== `command\0${value}\0`) return undefined;
    }
    // Only the parent repository's filters are disabled. Compare gitlinks without running status in children.
    const status = yield* git.checked(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=dirty"],
      filters,
    );
    const dirty = status !== "";
    // An unchanged gitlink cannot prove its worktree clean, even when the app is in a sibling directory.
    if (!dirty && (yield* indexHasGitlink(git))) return undefined;
    return { head, ...(branch === undefined ? {} : { branch }), dirty };
  },
  Effect.catch(() => Effect.succeed(undefined)),
);
