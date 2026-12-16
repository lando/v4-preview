import { realpath } from "node:fs/promises";
import { AuthorizeProjectGitHostAccess } from "@lando/landofile/ports";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { requireProjectApproval } from "./authorize.ts";
import { coveredContentDigest, makeHostApprovalStore } from "./store.ts";

/** Preserve anonymous access while requiring a grant for the repository's host credentials. */
export const projectGitApprovalLayer = (explicitRoot?: string) =>
  Layer.effect(
    AuthorizeProjectGitHostAccess,
    Effect.gen(function* () {
      const stateStore = yield* StateStore;
      return ({ appRoot, origin, url, authentication }) => {
        const items = [{ kind: "git-credentials", file: origin.file, path: origin.path }] as const;
        const root = Effect.tryPromise(() => realpath(appRoot));
        const currentRoot = root.pipe(Effect.orElseSucceed(() => undefined));
        return Effect.gen(function* () {
          const canonicalRoot = yield* root;
          const store = yield* makeHostApprovalStore(stateStore);
          const scope = coveredContentDigest("git-repository", url);
          const failure = () =>
            new HostApprovalRequiredError({
              appRoot: canonicalRoot,
              items,
              message: "The project root changed before Git credential use.",
              remediation: "Review the Git include and rerun the command.",
            });
          yield* requireProjectApproval(
            store,
            {
              canonicalRoot,
              scope: `git:${scope}`,
              digest: coveredContentDigest("git-credentials", [url, authentication]),
              items,
              verifyUnchanged: Effect.flatMap(currentRoot, (observed) =>
                observed === canonicalRoot ? Effect.void : Effect.fail(failure()),
              ),
            },
            explicitRoot === canonicalRoot ? () => Effect.succeed(true) : undefined,
          );
        }).pipe(
          mapFailures((error) =>
            error._tag === "HostApprovalRequiredError"
              ? error
              : new HostApprovalRequiredError({
                  appRoot,
                  items,
                  message: "Lando could not verify project approval for accessing Git credentials.",
                  remediation: "Check the permissions on the project and approval store before retrying.",
                }),
          ),
        );
      };
    }),
  );
