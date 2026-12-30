import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { openWorktreeView } from "./git-view.ts";
import { type InertGitHost, gitFs, optionalStat } from "./inert-git.ts";
import { copyWorktreeIndex } from "./worktree-index.ts";
import { openGitWorktree } from "./worktree-pin.ts";
import { isObjectId, removeNewline } from "./worktree-repository.ts";

const enclosingCheckout = Effect.fnUntraced(function* (root: string) {
  let current = yield* gitFs(
    () => realpath(root),
    "The app root could not be inspected.",
    "not-a-repository",
  );
  while (true) {
    const entry = yield* gitFs(
      () => optionalStat(join(current, ".git")),
      "The checkout's Git entry could not be inspected.",
      "not-a-repository",
    );
    if (entry !== undefined) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
});

export const gitHeadInfo = Effect.fnUntraced(
  function* (host: InertGitHost, root: string) {
    const checkoutRoot = yield* enclosingCheckout(root);
    if (checkoutRoot === undefined) return undefined;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const repo = yield* openGitWorktree(host, checkoutRoot);
        const resolved = yield* repo.refs.run(["rev-parse", "--verify", "HEAD^{commit}"]);
        const head = removeNewline(resolved.stdout);
        if (resolved.exitCode !== 0 || !isObjectId(head)) return undefined;
        const ref = yield* repo.refs.run(["symbolic-ref", "--quiet", "HEAD"]);
        if (ref.exitCode !== 0 && ref.exitCode !== 1) return undefined;
        const branch = ref.exitCode === 0 ? removeNewline(ref.stdout).slice("refs/heads/".length) : undefined;
        const view = yield* openWorktreeView(host, repo, { head });
        const index = yield* copyWorktreeIndex(repo, view);
        const status = yield* index.original.run([
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignore-submodules=dirty",
        ]);
        if (status.exitCode !== 0) return undefined;
        const dirty = status.stdout !== "";
        // An unchanged gitlink cannot prove its worktree clean, even when the app is in a sibling directory.
        if (!dirty && index.entries.some(({ mode }) => mode === "160000")) return undefined;
        return { head, ...(branch === undefined ? {} : { branch }), dirty };
      }),
    );
  },
  Effect.catch(() => Effect.succeed(undefined)),
);
