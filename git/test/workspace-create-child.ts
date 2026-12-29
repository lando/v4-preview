import { createWorkspaceRepository } from "@lando/git/workspace-repository";
import { pinGitWorktree } from "@lando/git/worktree-pin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { makeInertGitHost } from "../src/inert-git.ts";
import { hostGitRunner } from "./support.ts";

const [root, stage, home, path, commit, token] = process.argv.slice(2);
if (!root || !stage || !home || !path || !commit || !token)
  throw new Error("Expected workspace creation arguments");

const runner = hostGitRunner();

await Effect.runPromise(
  Effect.gen(function* () {
    const host = yield* makeInertGitHost({
      runner: {
        ...runner,
        run: (request) =>
          runner.run(request).pipe(
            Effect.tap(() => {
              if (!request.args.includes("read-tree")) return Effect.void;
              process.stdin.resume();
              process.stdout.write("files written\n");
              return Effect.never;
            }),
          ),
      },
      stagingDirectory: stage,
      environment: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        XDG_CONFIG_HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
      },
      privateFileAccess: yield* PrivateFileAccessService,
    });
    const source = yield* pinGitWorktree(host, root);
    yield* createWorkspaceRepository({ host, source, path, branch: "fix-cart", commit, token });
  }).pipe(Effect.provide(PrivateFileAccessService.layer)),
);
