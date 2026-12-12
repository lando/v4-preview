import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";

import { EventService, Renderer } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { makeInteractionPrompter } from "../interaction/prompter";
import { retainedRecipeSourceStore } from "../recipes/runtime-sources";
import { recipeTsConsent } from "../recipes/ts-consent";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { makeLandoRuntime } from "../runtime/layer";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import { runSetup } from "./cli-adapters/app-lifecycle";
import { runMetaShellenv, runMetaUninstall } from "./cli-adapters/meta-plugin";
import { initOptionsFromInput } from "./command-specs/apps/init";
import type { CommandTokens } from "./command-tokens";
import { initApp } from "./commands/init";
import { makeInitWarning, renderInitCompletion } from "./commands/init-output.ts";
import { initUsesMachineOutput, makeInitReview } from "./commands/init-review.ts";
import { compiledCommandInputFromArgv } from "./compiled-input";
import { activeResultFormat, runCompiledCommand, runWithProcessAbortSignal } from "./compiled-runtime";

export const runNativeOnlyBuiltIn = async (
  entry: BuiltInCommandEntry,
  tokens: CommandTokens,
  parentSignal?: AbortSignal,
  context?: CliInvocationContext,
): Promise<void> => {
  if (parentSignal?.aborted) return;
  const signalOptions = parentSignal === undefined ? {} : { signal: parentSignal };
  switch (entry.spec.id) {
    case "apps:init": {
      const input = compiledCommandInputFromArgv(entry.spec.id, tokens.argv, {
        tokens,
        ...(context === undefined ? {} : { context }),
      });
      let reviewed = false;
      await runWithProcessAbortSignal(
        (signal) =>
          runCompiledCommand(
            Effect.gen(function* () {
              const events = yield* EventService;
              const privateFileAccess = yield* PrivateFileAccessService;
              const format = activeResultFormat();
              const onWarn = yield* makeInitWarning();
              const { trust, ...options } = initOptionsFromInput(input, context);
              const renderer = yield* Renderer;
              const nonInteractive =
                options.nonInteractive === true || initUsesMachineOutput(format, renderer.id);
              const interaction = yield* makeInteractionPrompter(signal);
              // Init's nonInteractive also covers machine output, so init never prompts for a recipe.ts
              // under a machine-readable --format the way inspection commands may.
              const consent = yield* recipeTsConsent.forAuthority(trust ? "granted" : "ask", {
                yes: options.yes === true,
                nonInteractive,
              });
              const onPrepared = yield* makeInitReview({
                format,
                yes: options.yes === true,
                nonInteractive,
                ...(context?.io.terminalColumns === undefined ? {} : { columns: context.io.terminalColumns }),
              });
              const { store: recipeSourceStore, registryClient } = yield* retainedRecipeSourceStore(
                options.registryUrl,
              );
              return yield* initApp({
                recipeSourceStore,
                registryClient,
                ...options,
                nonInteractive,
                interaction,
                ...(onPrepared === undefined
                  ? {}
                  : {
                      onPrepared: async (review, context) => {
                        await onPrepared(review, context);
                        reviewed = true;
                      },
                    }),
                signal,
                onWarn,
                recipeTsConsent: consent,
                events,
                privateFileAccess,
              });
            }),
            makeLandoRuntime(
              cliRuntimeOptions(
                { bootstrap: "minimal", plugins: { policy: "discovery" } },
                context?.env,
                context?.coldConfig,
              ),
            ),
            (result) => renderInitCompletion(result, reviewed),
            { signal, ...(context === undefined ? {} : { context }) },
          ),
        signalOptions,
      );
      return;
    }
    case "meta:setup":
      await runWithProcessAbortSignal((signal) => runSetup(tokens, signal, context), signalOptions);
      return;
    case "meta:shellenv":
      await runWithProcessAbortSignal((signal) => runMetaShellenv(tokens, signal, context), signalOptions);
      return;
    case "meta:uninstall":
      await runWithProcessAbortSignal((signal) => runMetaUninstall(tokens, signal, context), signalOptions);
      return;
    default:
      throw new TypeError(`Built-in command ${entry.spec.id} is not embedding-exempt.`);
  }
};
