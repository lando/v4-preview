import { realpath } from "node:fs/promises";
import { type PendingApproval, gitCredentialsApproval, writeApprovals } from "@lando/landofile/approval-text";
import { AuthorizeProjectGitHostAccess } from "@lando/landofile/ports";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { Effect, Layer } from "effect";
import { type DecideProjectApproval, confirmProjectHostApproval, makeProjectApprovals } from "./authorize.ts";
import { reportApprovals } from "./masking.ts";
import { coveredContentDigest } from "./store.ts";

/** Preserve anonymous access while requiring a grant for the repository's host credentials. */
export const projectGitApprovalLayer = (
  explicitRoot?: string,
  decide: DecideProjectApproval = confirmProjectHostApproval,
  onAdmitted?: (item: PendingApproval) => void,
) =>
  Layer.effect(
    AuthorizeProjectGitHostAccess,
    Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const approve = yield* makeProjectApprovals(explicitRoot, (request) =>
        decide(request).pipe(Effect.provide(context)),
      );
      return ({ appRoot, origin, url, authentication }) => {
        const item = gitCredentialsApproval(origin, { url, authentication });
        const items = [item] as const;
        const root = Effect.tryPromise(() => realpath(appRoot));
        const currentRoot = root.pipe(Effect.orElseSucceed(() => undefined));
        return Effect.gen(function* () {
          const report = yield* reportApprovals;
          const canonicalRoot = yield* root;
          const scope = coveredContentDigest("git-repository", url);
          const failure = () =>
            new HostApprovalRequiredError({
              appRoot: canonicalRoot,
              items: report(items),
              message: "The project root changed before Git credential use.",
              remediation: "Review the Git include and rerun the command.",
            });
          yield* approve(
            {
              canonicalRoot,
              grants: [
                {
                  scope: `git:${scope}`,
                  digests: [coveredContentDigest("git-credentials", [url, authentication])],
                  items,
                },
              ],
              verify: Effect.flatMap(currentRoot, (observed) =>
                observed === canonicalRoot ? Effect.void : Effect.fail(failure()),
              ),
            },
            "ask",
          );
          onAdmitted?.(item);
        }).pipe(
          mapFailures((error) =>
            error._tag === "HostApprovalRequiredError"
              ? error
              : new HostApprovalRequiredError({
                  appRoot,
                  items: writeApprovals(items),
                  message: "Lando could not verify project approval for accessing Git credentials.",
                  remediation: "Check the permissions on the project and approval store before retrying.",
                }),
          ),
        );
      };
    }),
  );
