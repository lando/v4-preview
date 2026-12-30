import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { AppWorktreeError } from "@lando/sdk/errors";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import type { GitRepositoryError } from "./repository-error.ts";
import { gitRepositoryRequest } from "./repository-request.ts";

export interface GitWorktree {
  readonly path: string;
  readonly head: string;
  readonly branch?: string;
  readonly main: boolean;
  readonly locked?: boolean;
  readonly prunable?: boolean;
}

type WorktreeProblem = {
  readonly path: string;
  readonly reason: string;
  readonly message: string;
  readonly remediation: string;
};

export const worktreeProblem = (path: string, details: Omit<WorktreeProblem, "path">) =>
  new AppWorktreeError({ path, ...details });

const gitFailure = (path: string, command: string | undefined, cause: unknown) =>
  new AppWorktreeError({
    path,
    reason: "git-failed",
    message: `Git ${command ?? "command"} could not complete for this worktree.`,
    remediation: "Check the repository path, permissions, and host Git installation, then retry.",
    cause,
  });

/** Map a Git package failure into the public worktree error without losing its message or remedy. */
export const worktreeGitFailure = (path: string) => (error: GitRepositoryError) =>
  new AppWorktreeError({
    path,
    reason: error.reason,
    message: error.message,
    remediation: error.remediation,
    cause: error,
  });

export const worktreeGit = (runner: ProcessRunner["Service"], root: string) => {
  const run = (args: readonly string[], stdin?: string) => {
    const request = gitRepositoryRequest(
      root,
      [
        "-c",
        "core.ignoreStat=false",
        "-c",
        "submodule.recurse=false",
        "-c",
        "core.sparseCheckout=false",
        ...args,
      ],
      { timeoutMs: 120_000, ...(stdin === undefined ? {} : { stdin }) },
    );
    return runner
      .run({
        ...request,
        unsetEnv: [
          ...(request.unsetEnv ?? []),
          "GIT_CONFIG",
          "GIT_CONFIG_COUNT",
          "GIT_CONFIG_PARAMETERS",
          "GIT_ATTR_SOURCE",
          "GIT_LITERAL_PATHSPECS",
          "GIT_GLOB_PATHSPECS",
          "GIT_NOGLOB_PATHSPECS",
          "GIT_ICASE_PATHSPECS",
          "GIT_EXTERNAL_DIFF",
          "GIT_EXEC_PATH",
          "GIT_PROTOCOL_FROM_USER",
        ],
        env: {
          ...request.env,
          GIT_NO_REPLACE_OBJECTS: "1",
        },
      })
      .pipe(mapFailures((cause) => gitFailure(root, args[0], cause)));
  };
  const checked = (args: readonly string[], stdin?: string) =>
    run(args, stdin).pipe(
      Effect.flatMap(({ exitCode, stdout }) =>
        exitCode === 0 ? Effect.succeed(stdout) : Effect.fail(gitFailure(root, args[0], { exitCode })),
      ),
    );
  return { run, checked };
};

export const samePath = (left: string, right: string) => relative(left, right) === "";

export const underPath = (parent: string, path: string) => {
  const fromParent = relative(parent, path);
  return (
    fromParent !== "" && fromParent !== ".." && !isAbsolute(fromParent) && !fromParent.startsWith(`..${sep}`)
  );
};

export const isObjectId = (value: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);

const parseWorktrees = (stdout: string): readonly GitWorktree[] | undefined => {
  const records: GitWorktree[] = [];
  if (!stdout.endsWith("\0\0")) return undefined;
  for (const record of stdout.slice(0, -2).split("\0\0")) {
    const [first, ...fields] = record.split("\0");
    if (!first?.startsWith("worktree ")) return undefined;
    const path = first.slice("worktree ".length);
    if (!isAbsolute(path) || path.includes("\uFFFD") || records.some((entry) => samePath(entry.path, path)))
      return undefined;
    const head = fields.find((field) => field.startsWith("HEAD "))?.slice("HEAD ".length);
    const ref = fields.find((field) => field.startsWith("branch "))?.slice("branch ".length);
    const bare = records.length === 0 && fields.includes("bare");
    if (
      (!bare && (head === undefined || !isObjectId(head))) ||
      (ref !== undefined && !ref.startsWith("refs/heads/"))
    )
      return undefined;
    const branch = ref?.slice("refs/heads/".length);
    records.push({
      path: resolve(path),
      head: head ?? "",
      main: records.length === 0,
      ...(branch === undefined ? {} : { branch }),
      ...(fields.some((field) => field === "locked" || field.startsWith("locked ")) ? { locked: true } : {}),
      ...(fields.some((field) => field === "prunable" || field.startsWith("prunable "))
        ? { prunable: true }
        : {}),
    });
  }
  return records;
};

const parsePlainWorktrees = (stdout: string): readonly GitWorktree[] | undefined => {
  if (!stdout.endsWith("\n\n")) return undefined;
  const records: GitWorktree[] = [];
  for (const block of stdout.slice(0, -2).split("\n\n")) {
    const lines = block.split("\n");
    const first = lines.shift();
    if (first?.startsWith("worktree ") !== true) return undefined;
    const path = first.slice("worktree ".length);
    if (
      !isAbsolute(path) ||
      path.includes("\uFFFD") ||
      path.includes("\0") ||
      records.some((entry) => samePath(entry.path, path))
    )
      return undefined;
    let at = 0;
    let head: string | undefined;
    let ref: string | undefined;
    let bare = false;
    let locked = false;
    let prunable = false;
    let line = lines[at++];
    if (line === undefined) return undefined;
    if (line.startsWith("HEAD ")) {
      head = line.slice("HEAD ".length);
      if (!isObjectId(head)) return undefined;
      line = lines[at++];
    }
    if (line?.startsWith("branch ") === true) {
      if (head === undefined) return undefined;
      ref = line.slice("branch ".length);
      if (!ref.startsWith("refs/heads/")) return undefined;
      line = lines[at++];
    } else if (line === "detached") {
      if (head === undefined) return undefined;
      line = lines[at++];
    } else if (line === "bare") {
      if (records.length !== 0 || head !== undefined) return undefined;
      bare = true;
      line = lines[at++];
    }
    if (line === "locked" || line?.startsWith("locked ") === true) {
      locked = true;
      line = lines[at++];
    }
    if (line === "prunable" || line?.startsWith("prunable ") === true) {
      prunable = true;
      line = lines[at++];
    }
    if (line !== undefined || (!bare && head === undefined)) return undefined;
    const branch = ref?.slice("refs/heads/".length);
    records.push({
      path: resolve(path),
      head: head ?? "",
      main: records.length === 0,
      ...(branch === undefined ? {} : { branch }),
      ...(locked ? { locked: true } : {}),
      ...(prunable ? { prunable: true } : {}),
    });
  }
  return records.length === 0 ? undefined : records;
};

export const removeNewline = (stdout: string) => stdout.replace(/\n$/u, "");

export const resolveWorktreeRef = Effect.fnUntraced(function* <E>(
  git: {
    readonly run: (
      args: readonly string[],
    ) => Effect.Effect<
      { readonly exitCode: number | undefined; readonly stdout: string; readonly stderr: string },
      E
    >;
  },
  path: string,
  ref: string,
) {
  const invalid = worktreeProblem(path, {
    reason: "invalid-ref",
    message: "The starting ref did not resolve unambiguously to a commit.",
    remediation: "Provide an existing full ref, commit ID, or unambiguous revision.",
  });
  if (ref === "" || ref.startsWith("-") || ref.includes("\0")) return yield* invalid;
  const revision = yield* git.run(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  const head = removeNewline(revision.stdout);
  if (revision.exitCode !== 0 || revision.stderr !== "" || !isObjectId(head)) return yield* invalid;
  return head;
});

export const worktreeRepositoryWith = Effect.fnUntraced(function* (
  runner: ProcessRunner["Service"],
  root: string,
) {
  const git = worktreeGit(runner, root);
  const common = yield* git.checked(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const commonDir = yield* Effect.tryPromise({
    try: () => realpath(removeNewline(common)),
    catch: (cause) => gitFailure(root, "rev-parse", cause),
  });
  const listed = yield* git.run(["worktree", "list", "--porcelain", "-z"]);
  let records: readonly GitWorktree[] | undefined;
  if (listed.exitCode === 0) records = parseWorktrees(listed.stdout);
  else if (listed.exitCode === 129) {
    const plain = yield* git.run(["worktree", "list", "--porcelain"]);
    if (plain.exitCode !== 0) return yield* gitFailure(root, "worktree", { exitCode: plain.exitCode });
    records = parsePlainWorktrees(plain.stdout);
  } else return yield* gitFailure(root, "worktree", { exitCode: listed.exitCode });
  if (records === undefined)
    return yield* worktreeProblem(root, {
      reason: "invalid-list",
      message: "Git did not return a valid worktree list.",
      remediation: "Inspect `git worktree list --porcelain` and repair inconsistent records before retrying.",
    });
  return { git, runner, commonDir, records };
});

export const worktreeRepository = Effect.fnUntraced(function* (root: string) {
  return yield* worktreeRepositoryWith(yield* ProcessRunner, root);
});

export const linkedWorktreeGitDir = Effect.fnUntraced(function* (
  path: string,
  commonDir: string,
  git: ReturnType<typeof worktreeGit>,
) {
  const identity = yield* Effect.gen(function* () {
    if (!path.includes("\n")) {
      const output = removeNewline(
        yield* git.checked([
          "rev-parse",
          "--show-toplevel",
          "--absolute-git-dir",
          "--path-format=absolute",
          "--git-common-dir",
        ]),
      );
      const lines = output.split("\n");
      if (lines.length !== 3) return undefined;
      const [top, gitDir, common] = lines;
      if (top === undefined || gitDir === undefined || common === undefined) return undefined;
      return { top, gitDir, common };
    }
    const top = removeNewline(yield* git.checked(["rev-parse", "--show-toplevel"]));
    const gitDir = removeNewline(yield* git.checked(["rev-parse", "--absolute-git-dir"]));
    const common = removeNewline(
      yield* git.checked(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    );
    return { top, gitDir, common };
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));
  if (identity === undefined) return undefined;
  const { top, gitDir, common } = identity;
  return yield* Effect.tryPromise(async () => {
    if (
      !samePath(path, top) ||
      !samePath(path, await realpath(path)) ||
      !samePath(commonDir, await realpath(common))
    )
      return undefined;
    const worktrees = join(commonDir, "worktrees");
    if (!samePath(dirname(gitDir), worktrees) || !samePath(gitDir, await realpath(gitDir))) return undefined;
    const pointer = join(path, ".git");
    const backlink = join(gitDir, "gitdir");
    if (!(await lstat(pointer)).isFile() || !(await lstat(backlink)).isFile()) return undefined;
    return samePath(resolve(gitDir, removeNewline(await readFile(backlink, "utf8"))), pointer)
      ? gitDir
      : undefined;
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));
});
