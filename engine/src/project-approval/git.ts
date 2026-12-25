import { realpath } from "node:fs/promises";
import { type PendingApproval, gitCredentialsApproval, writeApprovals } from "@lando/landofile/approval-text";
import { AuthorizeProjectGitHostAccess } from "@lando/landofile/ports";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { InteractionService, Renderer, StateStore } from "@lando/sdk/services";
import { Effect, Layer, Option } from "effect";
import {
  type DecideProjectApproval,
  ProjectApprovalPrompt,
  confirmProjectHostApproval,
  requireProjectApprovals,
} from "./authorize.ts";
import { reportApprovals } from "./masking.ts";
import { coveredContentDigest } from "./store.ts";

/** Preserve anonymous access while requiring a grant for the repository's host credentials. */
export const projectGitApprovalLayer = (
  explicitRoot?: string,
  decide?: DecideProjectApproval,
  onAdmitted?: (item: PendingApproval) => void,
) =>
  Layer.effect(
    AuthorizeProjectGitHostAccess,
    Effect.gen(function* () {
      const stateStore = yield* StateStore;
      const interaction = yield* Effect.serviceOption(InteractionService);
      const renderer = yield* Effect.serviceOption(Renderer);
      const prompt = yield* ProjectApprovalPrompt;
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
          yield* requireProjectApprovals(
            stateStore,
            {
              canonicalRoot,
              grants: [
                {
                  scope: `git:${scope}`,
                  digest: coveredContentDigest("git-credentials", [url, authentication]),
                  items,
                },
              ],
              verify: Effect.flatMap(currentRoot, (observed) =>
                observed === canonicalRoot ? Effect.void : Effect.fail(failure()),
              ),
            },
            (request) => {
              if (explicitRoot === canonicalRoot) return Effect.succeed(true);
              if (decide !== undefined) return decide(request);
              if (Option.isNone(interaction) || (Option.isSome(renderer) && renderer.value.id === "json"))
                return Effect.succeed(false);
              return confirmProjectHostApproval(request).pipe(
                Effect.provideService(InteractionService, interaction.value),
                Effect.provideService(ProjectApprovalPrompt, prompt),
              );
            },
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
