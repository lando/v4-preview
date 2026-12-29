import type { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { gitRepositoryRequest } from "./repository-request.ts";

type GitConfigEntry = readonly [key: string, value: string];

export const worktreeGit = (runner: ProcessRunner["Service"], root: string) => {
  const run = (args: readonly string[], config: readonly GitConfigEntry[] = []) => {
    const request = gitRepositoryRequest(
      root,
      [
        "-c",
        "core.hooksPath=",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.ignoreStat=false",
        "-c",
        "submodule.recurse=false",
        "-c",
        "core.sparseCheckout=false",
        ...args,
      ],
      { timeoutMs: 120_000 },
    );
    return runner.run({
      ...request,
      unsetEnv: [
        ...(request.unsetEnv ?? []),
        "GIT_CONFIG",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_ATTR_SOURCE",
        "GIT_EXTERNAL_DIFF",
        "GIT_EXEC_PATH",
        "GIT_ALLOW_PROTOCOL",
        "GIT_PROTOCOL_FROM_USER",
      ],
      env: {
        ...request.env,
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_ALLOW_PROTOCOL: "",
        // A filter subsection name can contain '=', so a "-c key=value" argument cannot encode every key.
        GIT_CONFIG_COUNT: String(config.length),
        ...Object.fromEntries(
          config.flatMap(([key, value], index) => [
            [`GIT_CONFIG_KEY_${index}`, key],
            [`GIT_CONFIG_VALUE_${index}`, value],
          ]),
        ),
      },
    });
  };
  const checked = (args: readonly string[], config?: readonly GitConfigEntry[]) =>
    run(args, config).pipe(
      Effect.flatMap(({ exitCode, stdout }) =>
        exitCode === 0 ? Effect.succeed(stdout) : Effect.fail(undefined),
      ),
    );
  const inertFilters = Effect.gen(function* () {
    const keys = yield* checked(["config", "--null", "--name-only", "--list"]);
    const drivers = new Set<string>();
    for (const key of keys.split("\0")) {
      const driver = /^(filter\..+)\.(?:process|smudge|clean|required)$/su.exec(key)?.[1];
      if (driver !== undefined) drivers.add(driver);
    }
    return [...drivers].flatMap((driver): readonly GitConfigEntry[] => [
      [`${driver}.process`, ""],
      [`${driver}.smudge`, ""],
      [`${driver}.clean`, ""],
      [`${driver}.required`, "false"],
    ]);
  });
  return { run, checked, inertFilters };
};

export const isObjectId = (value: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);

export const removeNewline = (stdout: string) => stdout.replace(/\n$/u, "");
