import { ScratchInitAppPort } from "@lando/engine/scratch-app/service";
import { RecipeTrustRequiredError, ScratchAppError } from "@lando/sdk/errors";
import { InteractionService, type ProcessRunner, type StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";

import { initApp } from "../cli/commands/init";
import { retainedRecipeSourceStore } from "../recipes/runtime-sources";
import { recipeTsConsent } from "../recipes/ts-consent";

// The refusal already says how to authorize recipe.ts; recipe prompt remediation would not.
const explainRecipeTsRefusal = (cause: unknown) =>
  cause instanceof RecipeTrustRequiredError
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
    const context = yield* Effect.context<ProcessRunner | StateStore>();
    const run = Effect.runPromiseWith(context);
    return ScratchInitAppPort.of({
      initApp: ({ trustRecipeTs, interaction, ...options }) =>
        run(
          Effect.gen(function* () {
            const { store: recipeSourceStore } = yield* retainedRecipeSourceStore();
            const decide = recipeTsConsent.fromCaller({
              trust: trustRecipeTs === true,
              ...(options.yes === undefined ? {} : { yes: options.yes }),
              ...(options.nonInteractive === undefined ? {} : { nonInteractive: options.nonInteractive }),
            });
            const consent = yield* interaction === undefined
              ? decide
              : decide.pipe(Effect.provideService(InteractionService, interaction));
            return yield* initApp({
              recipeSourceStore,
              ...options,
              recipeTsConsent: consent,
              privateFileAccess,
            });
          }),
        ).catch((cause: unknown) => {
          throw explainRecipeTsRefusal(cause);
        }),
    });
  }),
);
