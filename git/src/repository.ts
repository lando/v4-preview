import { realpath } from "node:fs/promises";
import { parse, resolve } from "node:path";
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
