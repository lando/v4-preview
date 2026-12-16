import { relative } from "node:path";
import {
  AuthorizeProjectTypeScript,
  prepareTypeScriptApprovalContent,
} from "@lando/landofile/typescript-approval-content";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { ProcessRunner, StateStore } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { type DecideProjectApproval, requireProjectApproval } from "./authorize.ts";
import { makeHostApprovalStore } from "./store.ts";

/** Supply the source loader with an invocation's approval decision policy. */
export const projectTypeScriptApprovalLayer = (decide?: DecideProjectApproval) =>
  Layer.effect(
    AuthorizeProjectTypeScript,
    Effect.gen(function* () {
      const stateStore = yield* StateStore;
      const runner = yield* ProcessRunner;
      return (appRoot, source) =>
        Effect.gen(function* () {
          const items = [{ kind: "typescript", file: source.filePath, path: [] }] as const;
          const review = yield* prepareTypeScriptApprovalContent(appRoot, [source], runner);
          const store = yield* makeHostApprovalStore(stateStore);
          yield* requireProjectApproval(
            store,
            {
              ...review,
              scope: `typescript:${relative(appRoot, source.filePath)}`,
              items,
            },
            decide,
          );
        }).pipe(
          mapFailures((error) =>
            error._tag === "HostApprovalRequiredError"
              ? error
              : new HostApprovalRequiredError({
                  appRoot,
                  items: [{ kind: "typescript", file: source.filePath, path: [] }],
                  message: "Lando could not verify the reviewed TypeScript configuration.",
                  remediation:
                    "Check that the selected Landofile, its dependencies, and the approval store are readable. Review and approve the current configuration before retrying.",
                }),
          ),
        );
    }),
  );
