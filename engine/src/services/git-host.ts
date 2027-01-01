import { join } from "node:path";
import { makeInertGitHost } from "@lando/git/inert-git";
import { GitRepositoryError } from "@lando/git/repository-error";
import { PathsService, ProcessRunner } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { inspectGitConfigEnvironment } from "./git-global-ignore-file.ts";
import { resolveScopedHostEnv } from "./host-execution-context.ts";

/** One inert host for every engine Git operation that can read or write checkout content. */
export const makeEngineGitHost = Effect.fnUntraced(function* () {
  const runner = yield* ProcessRunner;
  const paths = yield* PathsService;
  const privateFileAccess = yield* PrivateFileAccessService;
  const env = (yield* resolveScopedHostEnv(process.env)) ?? {};
  const inspected = inspectGitConfigEnvironment(
    env.HOME === undefined && env.USERPROFILE === undefined
      ? { ...env, HOME: join(paths.roots.userDataRoot, "git-no-home") }
      : env,
  );
  if (inspected.status === "unsafe") {
    const variable = "pathSetting" in inspected ? inspected.pathSetting : "HOME";
    return yield* new GitRepositoryError({
      reason: "git-unavailable",
      message: `The host Git environment could not be determined because ${variable} is unusable.`,
      remediation: `Set ${variable} to an absolute path, then retry.`,
    });
  }
  if (inspected.status === "unavailable") {
    return yield* new GitRepositoryError({
      reason: "git-unavailable",
      message: "The host Git environment could not be determined because PATH is not set.",
      remediation: "Set PATH so host Git can be found, then retry.",
    });
  }
  return yield* makeInertGitHost({
    runner,
    environment: inspected.environment,
    stagingDirectory: join(paths.roots.userDataRoot, "workspaces", "staging"),
    privateFileAccess,
  });
});
