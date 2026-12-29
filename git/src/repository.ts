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
  const path = stdout?.replace(/\n$/u, "");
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
export const makeGitIgnoreProbe = Effect.fnUntraced(function* ({
  runner,
  path,
  systemRoot,
}: GitIgnoreProbeHost) {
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
  return (content: string, paths: readonly string[]) =>
    Effect.gen(function* () {
      yield* Effect.tryPromise(() => writeFile(rules, content, { mode: 0o600 }));
      const result = yield* run(["check-ignore", "--no-index", "-z", "--stdin"], `${paths.join("\0")}\0`);
      // Git exits 1 when none of the paths are ignored.
      if ((result.exitCode !== 0 && result.exitCode !== 1) || result.stderr !== "")
        return yield* Effect.fail(undefined);
      const ignored = new Set(result.stdout.split("\0"));
      return paths.filter((name) => !ignored.has(name));
    });
});

export type GlobalConfigEnvironment = {
  readonly PATH: string;
  readonly HOME: string;
  readonly XDG_CONFIG_HOME: string;
  readonly GIT_CONFIG_GLOBAL?: string;
  readonly GIT_CONFIG_NOSYSTEM?: "1";
  readonly SystemRoot?: string;
};

export const gitEnvironment = ({
  PATH,
  HOME,
  XDG_CONFIG_HOME,
  GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM,
  SystemRoot,
}: GlobalConfigEnvironment): Record<string, string> => ({
  PATH,
  HOME,
  XDG_CONFIG_HOME,
  ...(GIT_CONFIG_GLOBAL === undefined ? {} : { GIT_CONFIG_GLOBAL }),
  ...(GIT_CONFIG_NOSYSTEM === undefined ? {} : { GIT_CONFIG_NOSYSTEM }),
  ...(SystemRoot === undefined ? {} : { SystemRoot }),
});

const runSanitizedGit = (
  runner: ProcessRunner["Service"],
  cmd: string,
  cwd: string,
  args: readonly string[],
  environment: GlobalConfigEnvironment,
  timeoutMs: number,
) => {
  const request = gitRepositoryRequest(cwd, args, { timeoutMs });
  return runner
    .run({
      ...request,
      cmd,
      replaceEnv: true,
      env: { ...request.env, ...gitEnvironment(environment) },
    })
    .pipe(Effect.result);
};

export type GitWorkTreeProbe =
  | { readonly status: "outside" }
  | { readonly status: "inside"; readonly root: string }
  | { readonly status: "git-directory" }
  | { readonly status: "unknown" };

/** Whether Git resolves `directory` inside a work tree, without allowing environment redirects. */
export const gitWorkTreeAt = Effect.fnUntraced(function* (
  runner: ProcessRunner["Service"],
  directory: string,
  environment: GlobalConfigEnvironment,
): Effect.fn.Return<GitWorkTreeProbe> {
  const cmd = Bun.which("git", { PATH: environment.PATH, cwd: directory });
  if (!cmd) return { status: "unknown" } as const;
  const inside = yield* runSanitizedGit(
    runner,
    cmd,
    directory,
    ["rev-parse", "--is-inside-work-tree"],
    environment,
    5_000,
  );
  if (Result.isFailure(inside)) return { status: "unknown" } as const;
  const { exitCode, stdout, stderr } = inside.success;
  if (exitCode === 0 && stderr === "" && stdout.trim() === "true") {
    const top = yield* runSanitizedGit(
      runner,
      cmd,
      directory,
      ["rev-parse", "--show-toplevel"],
      environment,
      5_000,
    );
    if (Result.isFailure(top) || top.success.exitCode !== 0 || top.success.stderr !== "")
      return { status: "unknown" } as const;
    const root = top.success.stdout.trim();
    // Git prints forward slashes on Windows.
    return root === ""
      ? ({ status: "unknown" } as const)
      : ({ status: "inside", root: resolve(root) } as const);
  }
  if (exitCode === 0 && stderr === "" && stdout.trim() === "false")
    return { status: "git-directory" } as const;
  if (exitCode !== 0 && stderr.includes("not a git repository")) return { status: "outside" } as const;
  return { status: "unknown" } as const;
});

const parseGlobalConfigOrigins = (stdout: string): readonly string[] | undefined => {
  if (stdout === "") return [];
  const fields = stdout.split("\0");
  if (fields[fields.length - 1] === "") fields.pop();
  if (fields.length % 3 !== 0) return undefined;
  const origins = new Set<string>();
  for (let index = 0; index < fields.length; index += 3) {
    const scope = fields[index];
    const origin = fields[index + 1];
    if (scope !== "global") continue;
    if (origin === undefined || !origin.startsWith("file:")) return undefined;
    const path = origin.slice("file:".length);
    if (path === "") return undefined;
    origins.add(path);
  }
  return [...origins];
};

/** Read both global files and their includes from a neutral cwd. Accept global-scope values only. */
export const readGlobalExcludesConfig = Effect.fnUntraced(function* (
  runner: ProcessRunner["Service"],
  environment: GlobalConfigEnvironment,
) {
  const { HOME, PATH } = environment;
  const cwd = parse(HOME).root;
  const cmd = Bun.which("git", { PATH, cwd });
  if (!cmd) return { status: "unavailable" } as const;
  const configEnv = gitEnvironment(environment);
  const runConfig = (args: readonly string[]) =>
    runner
      .run({
        cmd,
        args,
        cwd,
        capture: true,
        timeoutMs: 2_000,
        replaceEnv: true,
        env: configEnv,
      })
      .pipe(Effect.result);
  const listed = yield* runConfig([
    "config",
    "--null",
    "--show-scope",
    "--show-origin",
    "--includes",
    "--name-only",
    "--list",
  ]);
  if (Result.isFailure(listed) || listed.success.stderr !== "" || listed.success.exitCode !== 0)
    return { status: "unsafe" } as const;
  const origins = parseGlobalConfigOrigins(listed.success.stdout);
  if (origins === undefined) return { status: "unsafe" } as const;
  const result = yield* runConfig([
    "config",
    "--null",
    "--show-scope",
    "--show-origin",
    "--includes",
    "--path",
    "--get",
    "core.excludesFile",
  ]);
  if (Result.isFailure(result) || result.success.stderr !== "") return { status: "unsafe" } as const;
  const { exitCode, stdout } = result.success;
  if (exitCode === 1 && stdout === "") return { status: "absent", origins } as const;
  const [, origin, file] = /^global\0file:([^\0]+)\0([^\0]*)\0$/u.exec(stdout) ?? [];
  if (exitCode !== 0 || origin === undefined || file === undefined) return { status: "unsafe" } as const;
  return {
    status: "configured",
    origin,
    file,
    origins: origins.includes(origin) ? origins : [...origins, origin],
  } as const;
});
