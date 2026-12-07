import { ScratchInitAppPort } from "@lando/engine/scratch-app/service";
import { InteractionRequiredError, ScratchAppError } from "@lando/sdk/errors";
import { InteractionService, type ProcessRunner, type StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Option } from "effect";

import { initApp } from "../cli/commands/init";
import { makeRecipeTsAuthorization } from "../cli/commands/recipe-ts-authorization";
import { retainedRecipeSourceStore } from "../recipes/runtime-sources";
import { RECIPE_TS_TRUST_PROMPT } from "../recipes/ts-loader";

// The refusal already says how to authorize recipe.ts; recipe prompt remediation would not.
const explainRecipeTsRefusal = (cause: unknown) =>
  cause instanceof InteractionRequiredError && cause.promptName === RECIPE_TS_TRUST_PROMPT
    ? new ScratchAppError({
        message: cause.message,
        operation: "materialize",
        remediation: cause.remediation,
        cause,
      })
    : cause;

export const layer = Layer.effect(
  ScratchInitAppPort,
  Effect.gen(function* () {
    const privateFileAccess = yield* PrivateFileAccessService;
    const interaction = yield* Effect.serviceOption(InteractionService);
    const context = yield* Effect.context<ProcessRunner | StateStore>();
    const run = Effect.runPromiseWith(context);
    return ScratchInitAppPort.of({
      initApp: ({ recipeTs, ...options }) =>
        run(
          Effect.gen(function* () {
            const { store: recipeSourceStore } = yield* retainedRecipeSourceStore();
            const authorizeRecipeTs = yield* makeRecipeTsAuthorization({
              trust: recipeTs === "trusted",
              interactive: recipeTs === "confirm",
            }).pipe(
              Option.isSome(interaction)
                ? Effect.provideService(InteractionService, interaction.value)
                : (effect) => effect,
            );
            return yield* initApp({
              recipeSourceStore,
              ...options,
              ...(authorizeRecipeTs === undefined ? {} : { authorizeRecipeTs }),
              privateFileAccess,
            });
          }),
        ).catch((cause: unknown) => {
          throw explainRecipeTsRefusal(cause);
        }),
    });
  }),
);
