import { access, constants } from "node:fs/promises";
import { join } from "node:path";
import { isErrnoCode } from "@lando/sdk/errno";
import { Effect } from "effect";
import { type Git, gitExitError, gitFs, gitLines, gitOutput, oid, utf8 } from "./inert-git.ts";
import type { GitRepositoryError } from "./repository-error.ts";
import { type PinnedGit, requireCommit } from "./worktree-pin.ts";

type PeeledObject =
  | { readonly kind: "found"; readonly id: string; readonly type: string }
  /** Absent, empty or corrupt. The error has what Git says about it. */
  | { readonly kind: "lost"; readonly error: GitRepositoryError };

const unreadable = "Git could not read the repository's objects.";

/** What each object is once tags are followed. Git reads and verifies every commit and tag it answers for. */
export const peeledObjects = Effect.fnUntraced(function* (git: Git, ids: Iterable<string>) {
  const wanted = [...new Set(ids)];
  const objects = new Map<string, PeeledObject>();
  const lost = (stderr: string): PeeledObject => ({
    kind: "lost",
    error: gitExitError({ stderr, exitCode: undefined }, "The commit is not present.", "commit-missing"),
  });
  while (objects.size < wanted.length) {
    const asked = wanted.slice(objects.size);
    const result = yield* git.run(["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
      stdin: asked.map((id) => `${id}^{}\n`).join(""),
    });
    const answers = result.stdout.split("\n").slice(0, -1);
    // Git says why an object is lost on stderr. At a corrupt one it stops, and the rest must be asked again.
    const stopped = result.exitCode !== 0 && /^fatal: .*\b[0-9a-f]{40,64}\b/mu.test(result.stderr);
    const hostFailure = gitExitError(result, unreadable, "commit-missing").reason === "git-failed";
    if (hostFailure || answers.length > asked.length || stopped !== answers.length < asked.length)
      return yield* gitExitError(result, unreadable);
    const lines = result.stderr.split("\n");
    for (const [at, name] of asked.entries()) {
      const answer = answers[at];
      if (answer === undefined) {
        objects.set(name, lost(result.stderr));
        break;
      }
      const [id = "", type = ""] = answer.split(" ");
      const path = `${name.slice(0, 2)}/${name.slice(2)}`;
      objects.set(
        name,
        type === "missing"
          ? lost(lines.filter((line) => line.includes(name) || line.includes(path)).join("\n"))
          : { kind: "found", id, type },
      );
    }
  }
  return objects;
});

const stashesPerQuestion = 64;

/** The commits in the reflog of `refs/stash`, newest first. Git does not open them, so lost ones are listed. */
const stashCommits = Effect.fnUntraced(function* ({ refs, pin }: PinnedGit) {
  const stashes: string[] = [];
  const warnings: string[] = [];
  const failure = (stderr: string) =>
    gitExitError({ stderr, exitCode: undefined }, "Git could not list the stashes.");
  while (true) {
    const { stdout, stderr, exitCode } = yield* refs.run([
      "rev-parse",
      ...Array.from({ length: stashesPerQuestion }, (_, at) => `refs/stash@{${stashes.length + at}}`),
    ]);
    stashes.push(...stdout.split("\n").filter(oid));
    warnings.push(...(stderr.match(/^warning: .+$/gmu) ?? []));
    if (exitCode === 0) continue;
    const count = /^fatal: log for .+ only has (\d+) entries$/mu.exec(stderr)?.[1];
    if (count !== undefined) {
      // Git can answer once more than there are entries, with what the oldest one replaced.
      if (warnings.length === 0) return stashes.slice(0, Number(count));
      // After `git reflog delete`, Git can answer with the deleted commit in place of the next one. Reading
      // the log itself has them right, but leaves out the lost ones.
      const walked = (yield* gitOutput(refs, ["rev-list", "--walk-reflogs", "refs/stash", "--"]))
        .split("\n")
        .filter(oid);
      return walked.length === Number(count) ? walked : yield* failure(warnings.join("\n"));
    }
    if (!/^fatal: (?:log for .+ is empty$|ambiguous argument )/mu.test(stderr)) return yield* failure(stderr);
    // Git also calls a log empty that it may not read.
    const log = join(pin.commonDir, "logs", "refs", "stash");
    yield* gitFs(
      () =>
        access(log, constants.R_OK).catch((cause: unknown) => {
          if (!isErrnoCode(cause, "ENOENT")) throw cause;
        }),
      `Could not read ${log}.`,
    );
    return [];
  }
});

type NamedCommit = {
  readonly name: string;
  /** The object the name has when that is lost, which can be a tag. */
  readonly commit: string;
  readonly lost?: GitRepositoryError;
};

/** The commits that `HEAD`, a stash or any ref except a remote branch names, with those Git cannot read. */
export const namedCommits = Effect.fnUntraced(function* (repo: PinnedGit, knownHead?: string) {
  const git = repo.refs;
  const named: [NamedCommit, ...NamedCommit[]] = [
    {
      name: "HEAD",
      commit: knownHead ?? (yield* requireCommit(git, "HEAD", "The checkout has no usable HEAD commit.")),
    },
  ];
  const listed: { readonly name: string; readonly object: string }[] = [];
  yield* gitLines(git, ["for-each-ref", "--format=%(refname)%00%(objectname)"], {}, (line) => {
    const [name = "", object = ""] = line.split("\0");
    if (!name.startsWith("refs/remotes/")) listed.push({ name: utf8(name), object });
  });
  const newest = listed.findIndex(({ name }) => name === "refs/stash");
  if (newest !== -1) {
    // Only the newest stash is a ref. The older ones are its reflog.
    const stashes = yield* stashCommits(repo);
    // Deleting a reflog entry leaves the ref where it was.
    const replaced = stashes[0] === listed[newest]?.object ? 1 : 0;
    listed.splice(newest, replaced, ...stashes.map((object, at) => ({ name: `stash@{${at}}`, object })));
  }
  const objects = yield* peeledObjects(
    git,
    listed.map(({ object }) => object),
  );
  for (const { name, object } of listed) {
    const peeled = objects.get(object);
    if (peeled?.kind === "lost") named.push({ name, commit: object, lost: peeled.error });
    // A tag can name another tag, or no commit at all.
    else if (peeled?.type === "commit") named.push({ name, commit: peeled.id });
  }
  return named;
});
