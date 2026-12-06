import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { GitFileState } from "@lando/landofile/ports";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";

type Runner = ProcessRunner["Service"];

const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
const key = (file: string): string => (caseInsensitive ? resolve(file).toLowerCase() : resolve(file));

const insideWorkTree = (root: string): boolean => {
  for (let directory = resolve(root); ; directory = dirname(directory)) {
    if (existsSync(join(directory, ".git"))) return true;
    if (dirname(directory) === directory) return false;
  }
};

/** Runs git in `root`; a missing binary, a timeout, or a nonzero exit yields no output. */
const git = (runner: Runner, root: string, args: readonly string[], stdin?: string) =>
  runner
    .run({
      cmd: "git",
      args: ["--no-optional-locks", ...args],
      cwd: root,
      capture: true,
      timeoutMs: 5_000,
      env: { GIT_TERMINAL_PROMPT: "0" },
      ...(stdin === undefined ? {} : { stdin }),
    })
    .pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout : undefined)),
      Effect.catch(() => Effect.succeed(undefined)),
    );

const entries = (stdout: string): readonly string[] => stdout.split("\0").filter((entry) => entry !== "");

/**
 * One `git ls-files` call classifies tracked and untracked files. A file it does not list is
 * ignored only when `git check-ignore` confirms it, so a path git cannot see stays unknown.
 */
export const gitFileStates =
  (runner: Runner) =>
  (root: string, files: readonly string[]): Effect.Effect<ReadonlyMap<string, GitFileState>> =>
    Effect.gen(function* () {
      const states = new Map<string, GitFileState>();
      if (files.length === 0 || !insideWorkTree(root)) return states;
      const pathspecs = files.map((file) => relative(root, file).split(sep).join("/"));
      const listed = yield* git(runner, root, [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "-t",
        "--",
        ...pathspecs,
      ]);
      if (listed === undefined) return states;
      const known = new Map<string, GitFileState>();
      for (const entry of entries(listed)) {
        const state = entry.startsWith("? ") ? "untracked" : "tracked";
        const path = key(join(root, entry.slice(2)));
        if (known.get(path) !== "tracked") known.set(path, state);
      }
      const unlisted = files.filter((file) => !known.has(key(file)));
      if (unlisted.length > 0) {
        const ignored = yield* git(
          runner,
          root,
          ["check-ignore", "-z", "--stdin"],
          unlisted.map((file) => `${relative(root, file).split(sep).join("/")}\0`).join(""),
        );
        for (const entry of entries(ignored ?? "")) known.set(key(join(root, entry)), "ignored");
      }
      for (const file of files) {
        const state = known.get(key(file));
        if (state !== undefined) states.set(file, state);
      }
      return states;
    });
