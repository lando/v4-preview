import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { Effect } from "effect";
import { type InertGitHost, gitExitError, gitFs } from "./inert-git.ts";
import { gitEnvironment } from "./repository.ts";
import { repositoryError } from "./repository-error.ts";

type WorktreeLocation = {
  readonly root: string;
  readonly gitDir: string;
  readonly commonDir: string;
};

export const worktreeSelectors = ({ root, gitDir, commonDir }: WorktreeLocation) => ({
  GIT_DIR: gitDir,
  GIT_COMMON_DIR: commonDir,
  GIT_WORK_TREE: root,
});

const configFields = (stdout: string) =>
  stdout === "" ? [] : stdout.endsWith("\0") ? stdout.slice(0, -1).split("\0") : undefined;

const configEntry = (field: string) => {
  const newline = field.indexOf("\n");
  return newline === -1
    ? ([field, undefined] as const)
    : ([field.slice(0, newline), field.slice(newline + 1)] as const);
};

const pathKeys = ["core.excludesfile", "core.attributesfile"] as const;

/** Ask only Git's config builtin to read includes in the pinned checkout's context. */
export const readEffectiveConfig = Effect.fnUntraced(function* (
  host: InertGitHost,
  directory: string,
  location: WorktreeLocation,
) {
  const { environment, runner } = host;
  const cmd = Bun.which("git", { PATH: environment.PATH, cwd: directory });
  if (cmd === null || !isAbsolute(cmd))
    return yield* repositoryError("git-unavailable", "An absolute path to host Git could not be found.");
  const env = {
    ...gitEnvironment(environment),
    ...worktreeSelectors(location),
    GIT_ALLOW_PROTOCOL: ":",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
  const message = "Could not read the checkout's effective Git configuration.";
  const run = (args: readonly string[]) =>
    runner
      .run({
        cmd,
        args: ["--no-pager", ...args],
        cwd: directory,
        capture: true,
        timeoutMs: 30_000, // A repository can include a FIFO, which never ends.
        replaceEnv: true,
        env,
      })
      .pipe(mapFailures((error) => gitExitError({ stderr: error.message, exitCode: undefined }, message)));
  const listed = yield* run(["config", "--null", "--show-scope", "--includes", "--list"]);
  if (listed.exitCode !== 0 || listed.stderr !== "") return yield* gitExitError(listed, message);
  const fields = configFields(listed.stdout);
  const malformed = repositoryError("git-failed", "Git returned malformed configuration data.");
  if (fields === undefined || fields.length % 2 !== 0) return yield* malformed;
  const config = new Map<string, string>();
  let worktreeSetting: { readonly value: string | undefined } | undefined;
  const { root, gitDir, commonDir } = location;
  for (let at = 0; at < fields.length; at += 2) {
    const scope = fields[at];
    const field = fields[at + 1];
    if (
      field === undefined ||
      (scope !== "system" &&
        scope !== "global" &&
        scope !== "local" &&
        scope !== "worktree" &&
        scope !== "unknown")
    )
      return yield* malformed;
    const [key, value] = configEntry(field);
    if (key === "") return yield* malformed;
    // A linked checkout does not inherit the main checkout's local core.worktree.
    if (key === "core.worktree" && (scope === "worktree" || (scope === "local" && gitDir === commonDir)))
      worktreeSetting = { value };
    config.set(key, value ?? "true");
  }
  if (worktreeSetting !== undefined) {
    const redirect = `Git configuration points outside the expected checkout at ${JSON.stringify(root)}.`;
    const { value } = worktreeSetting;
    if (value === undefined) return yield* repositoryError("git-redirected", redirect);
    const actual = yield* gitFs(() => realpath(resolve(gitDir, value)), redirect, "git-redirected");
    if (relative(actual, root) !== "") return yield* repositoryError("git-redirected", redirect);
  }

  const paths = new Map<string, string>();
  if (pathKeys.some((key) => config.has(key))) {
    const expanded = yield* run([
      "config",
      "--null",
      "--includes",
      "--type=path",
      "--get-regexp",
      "^core\\.(excludesfile|attributesfile)$",
    ]);
    if (expanded.exitCode !== 0 || expanded.stderr !== "") return yield* gitExitError(expanded, message);
    const expandedFields = configFields(expanded.stdout);
    if (expandedFields === undefined) return yield* malformed;
    for (const field of expandedFields) {
      const [key, value] = configEntry(field);
      if (value === undefined || !pathKeys.some((name) => name === key)) return yield* malformed;
      paths.set(key, value);
    }
    if (pathKeys.some((key) => paths.has(key) !== config.has(key)))
      return yield* repositoryError("unstable", "Git's content settings changed while they were read.");
  }
  return { config, paths, configuredWorktree: worktreeSetting !== undefined };
});
