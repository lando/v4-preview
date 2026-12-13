import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { gitRepositoryRequest } from "./repository-request.ts";

/** Missing Git, timeout, and nonzero exit leave the caller's observation unknown. */
export const probeGit =
  (runner: ProcessRunner["Service"], root: string) =>
  (args: readonly string[], stdin?: string): Effect.Effect<string | undefined> =>
    runner
      .run(gitRepositoryRequest(root, args, { timeoutMs: 5_000, ...(stdin === undefined ? {} : { stdin }) }))
      .pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout : undefined)),
        Effect.catch(() => Effect.succeed(undefined)),
      );

/** Linked worktrees share one canonical directory. An unavailable group never substitutes the app root. */
export const gitCommonDir = Effect.fnUntraced(function* (runner: ProcessRunner["Service"], root: string) {
  const stdout = yield* probeGit(runner, root)(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const path = stdout?.trim();
  return path === undefined || path === ""
    ? undefined
    : yield* Effect.tryPromise({
        try: () => realpath(resolve(path)),
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.succeed(undefined)));
});

type GitIgnoreProbeHost = {
  readonly runner: ProcessRunner["Service"];
  readonly path: string;
  readonly systemRoot: string | undefined;
};

/** Evaluate supplied rules, never using the current repository or rereading the user's excludes file. */
export const makeGitIgnoreProbe = Effect.fnUntraced(function* (
  { runner, path, systemRoot }: GitIgnoreProbeHost,
  basenames: readonly string[],
) {
  const cwd = yield* Effect.acquireRelease(
    Effect.tryPromise(() => mkdtemp(join(tmpdir(), "lando-git-ignore-probe-"))),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );
  const cmd = Bun.which("git", { PATH: path, cwd });
  if (!cmd) return yield* Effect.fail(undefined);
  const run = (args: readonly string[], stdin?: string) =>
    runner.run({
      cmd,
      args,
      cwd,
      ...(stdin === undefined ? {} : { stdin }),
      capture: true,
      timeoutMs: 2_000,
      replaceEnv: true,
      env: {
        PATH: path,
        HOME: cwd,
        XDG_CONFIG_HOME: cwd,
        GIT_CONFIG_NOSYSTEM: "1",
        ...(systemRoot ? { SystemRoot: systemRoot } : {}),
      },
    });
  const initialized = yield* run(["init", "--quiet", "--template="]);
  if (initialized.exitCode !== 0) return yield* Effect.fail(undefined);
  const rules = join(cwd, ".gitignore");
  const paths = basenames.map((name) => `${name}\0`).join("");
  return (content: string) =>
    Effect.gen(function* () {
      yield* Effect.tryPromise(() => writeFile(rules, content, { mode: 0o600 }));
      const result = yield* run(["check-ignore", "--no-index", "-z", "--stdin"], paths);
      // Git exits 1 when none of the paths are ignored.
      if ((result.exitCode !== 0 && result.exitCode !== 1) || result.stderr !== "")
        return yield* Effect.fail(undefined);
      const ignored = new Set(result.stdout.split("\0"));
      return basenames.filter((name) => !ignored.has(name));
    });
});

type GlobalConfigEnvironment = {
  readonly PATH: string;
  readonly HOME: string;
  readonly XDG_CONFIG_HOME: string;
  readonly GIT_CONFIG_GLOBAL?: string;
  readonly GIT_CONFIG_NOSYSTEM?: "1";
  readonly SystemRoot?: string;
};

/** Read both global files and their includes from a neutral cwd. Accept global-scope values only. */
export const readGlobalExcludesConfig = Effect.fnUntraced(function* (
  runner: ProcessRunner["Service"],
  {
    PATH,
    HOME,
    XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM,
    SystemRoot,
  }: GlobalConfigEnvironment,
) {
  const cwd = parse(HOME).root;
  const cmd = Bun.which("git", { PATH, cwd });
  if (!cmd) return { status: "unavailable" } as const;
  const result = yield* runner
    .run({
      cmd,
      args: [
        "config",
        "--null",
        "--show-scope",
        "--show-origin",
        "--includes",
        "--path",
        "--get",
        "core.excludesFile",
      ],
      cwd,
      capture: true,
      timeoutMs: 2_000,
      replaceEnv: true,
      env: {
        PATH,
        HOME,
        XDG_CONFIG_HOME,
        ...(GIT_CONFIG_GLOBAL === undefined ? {} : { GIT_CONFIG_GLOBAL }),
        ...(GIT_CONFIG_NOSYSTEM === undefined ? {} : { GIT_CONFIG_NOSYSTEM }),
        ...(SystemRoot === undefined ? {} : { SystemRoot }),
      },
    })
    .pipe(Effect.result);
  if (Result.isFailure(result) || result.success.stderr !== "") return { status: "unsafe" } as const;
  const { exitCode, stdout } = result.success;
  if (exitCode === 1 && stdout === "") return { status: "absent" } as const;
  const [, origin, file] = /^global\0file:([^\0]+)\0([^\0]+)\0$/u.exec(stdout) ?? [];
  if (exitCode !== 0 || origin === undefined || file === undefined) return { status: "unsafe" } as const;
  return { status: "configured", origin, file } as const;
});
