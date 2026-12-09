import { join } from "node:path";
import { resolveUserDataRoot, withConfigRootResolution } from "@lando/engine/config/roots";

import { tryPromiseSettled } from "@lando/sdk/abortable-promise";
import { mapFailures } from "@lando/sdk/command-result";
import { InitTargetExistsError } from "@lando/sdk/errors";
import { PathsService, type ProcessRunner } from "@lando/sdk/services";
import { makeTaskTree } from "@lando/sdk/task-progress";
import type { SourceSession } from "@lando/source-acquisition";
import { Effect, Option } from "effect";
import {
  RecipeInitCommitError,
  type RecipeInitReceipt,
  runRecipeInitPipeline,
} from "../../recipes/init-pipeline";
import type { RecipeInitPreview } from "../../recipes/prepared-init";
import type { PromptAnswers } from "../../recipes/prompts/index";
import { retainedRecipeSourceStore } from "../../recipes/runtime-sources";
import { mapSourceAcquisitionError } from "../../recipes/source-session";
import { type AgentSkillsResult, installAgentSkills } from "./agent-skills";
import type { InitAppOptions } from "./init-options";
import { prepareInitApp } from "./init-preparation";

export type { InitAppOptions } from "./init-options";
export { stripSecretInitAnswers } from "./init-preparation";

export interface InitAppResult {
  readonly appName: string;
  readonly directory: string;
  /** Collected nonsecret answers only. Secret prompt values are never returned. */
  readonly answers: PromptAnswers;
  readonly messages: readonly string[];
  readonly skippedScaffold: ReadonlyArray<string>;
  readonly preview: RecipeInitPreview;
  readonly receipt: RecipeInitReceipt;
  readonly agentSkills?: AgentSkillsResult;
}

const runInitWithSources = Effect.fn("InitApp.runWithSources")(function* (
  options: InitAppOptions & { readonly sources: SourceSession; readonly userDataRoot: string },
): Effect.fn.Return<InitAppResult, unknown, ProcessRunner> {
  const context = yield* Effect.context<ProcessRunner>();
  return yield* tryPromiseSettled({
    try: (signal) => {
      const bound = Effect.runPromiseWith(context);
      const run: ReturnType<typeof Effect.runPromiseWith<ProcessRunner>> = (effect, runOptions) =>
        bound(effect, {
          ...runOptions,
          signal: runOptions?.signal === undefined ? signal : AbortSignal.any([signal, runOptions.signal]),
        });
      return initAppInContext(
        {
          ...options,
          signal: options.signal ?? signal,
        },
        run,
      );
    },
    catch: (cause) => cause,
  });
});

/**
 * Initialize an app. Opens one SourceSession spanning acquisition, parent/asset
 * resolution, preparation, and publication when `options.sources` is omitted.
 * Prefer an outer scoped session for hosts that already hold a store.
 */
export const initApp = Effect.fn("InitApp.run")(function* (options: InitAppOptions) {
  const paths = yield* Effect.serviceOption(PathsService);
  const userDataRoot =
    options.userDataRoot ??
    Option.getOrUndefined(paths)?.roots.userDataRoot ??
    (yield* withConfigRootResolution(resolveUserDataRoot));
  if (options.sources !== undefined) {
    return yield* runInitWithSources({ ...options, userDataRoot, sources: options.sources });
  }
  const store = options.recipeSourceStore ?? (yield* retainedRecipeSourceStore(options.registryUrl)).store;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const sources = yield* store.session.pipe(mapFailures((error) => mapSourceAcquisitionError(error)));
      return yield* runInitWithSources({ ...options, userDataRoot, sources });
    }),
  );
});

const initAppInContext = async (
  options: InitAppOptions & { readonly userDataRoot: string },
  run: ReturnType<typeof Effect.runPromiseWith<ProcessRunner>>,
): Promise<InitAppResult> => {
  options.signal?.throwIfAborted();
  const { prepared, manifest, directory, publicAnswers, appName, interaction, reviewEligible } =
    await prepareInitApp(options);

  const filesToWrite = prepared.outputs;
  const initParentId = `init:${manifest.id}`;
  const tree = makeTaskTree(options.events, {
    parentId: initParentId,
    label: `Initialize ${appName}`,
    children: [
      { id: "render", label: `Render recipe files (${filesToWrite.length})` },
      ...(options.agentSkills === true ? [{ id: "agentskills", label: "Install agent skills" }] : []),
    ],
    mode: "list",
  });

  let messages: readonly string[] = [];
  const skippedScaffold = prepared.skippedScaffold;
  let receipt: RecipeInitReceipt;
  let renderStarted = false;

  try {
    if (prepared.conflicts[0] !== undefined) {
      const conflictPath = join(directory, prepared.conflicts[0]);
      throw new InitTargetExistsError({
        message: `Init target already has a Landofile: ${conflictPath}`,
        path: conflictPath,
        remediation: "Remove the existing Landofile or choose a different directory.",
      });
    }

    if (options.privateFileAccess === undefined) {
      throw new RecipeInitCommitError({
        message: "Private file access is unavailable for recipe initialization.",
        remediation: "Run initialization through the Lando runtime.",
        phase: "prepare",
        reason: "private-file-access-unavailable",
      });
    }
    const result = await run(
      runRecipeInitPipeline(
        {
          prepared,
          journalRoot: () => options.userDataRoot,
          privateFileAccess: options.privateFileAccess,
        },
        (review) =>
          Effect.gen(function* () {
            const onPrepared = options.onPrepared;
            if (reviewEligible && onPrepared !== undefined) {
              yield* Effect.tryPromise({
                try: async (signal) => {
                  const sharedSignal = options.signal ?? signal;
                  sharedSignal.throwIfAborted();
                  await onPrepared(review, { interaction, signal: sharedSignal });
                  sharedSignal.throwIfAborted();
                },
                catch: (cause) => cause,
              });
            }
            yield* tree.start;
            renderStarted = true;
            yield* tree.startTask("render");
          }),
      ),
      options.signal === undefined ? undefined : { signal: options.signal },
    );
    messages = result.messages;
    receipt = result.receipt;
  } catch (cause) {
    if (!renderStarted) throw cause;

    await run(tree.failTask("render", "Render failed"));
    await run(tree.close("Initialization failed"));
    throw cause;
  }

  await run(
    tree.completeTask(
      "render",
      `Rendered ${filesToWrite.length} ${filesToWrite.length === 1 ? "file" : "files"}`,
    ),
  );

  if (options.agentSkills !== true) {
    await run(tree.close(`Initialized ${appName}`));
    return {
      appName,
      directory,
      answers: publicAnswers,
      messages,
      skippedScaffold,
      preview: prepared.preview,
      receipt,
    };
  }

  await run(tree.startTask("agentskills"));
  let agentSkills: AgentSkillsResult;
  try {
    agentSkills = await run(
      installAgentSkills({ appRoot: directory }),
      options.signal === undefined ? undefined : { signal: options.signal },
    );
  } catch (cause) {
    await run(tree.failTask("agentskills", "Agent skill installation failed"));
    await run(tree.close("Initialization failed"));
    throw cause;
  }
  await run(tree.completeTask("agentskills", "Installed agent skills"));
  await run(tree.close(`Initialized ${appName}`));
  return {
    appName,
    directory,
    answers: publicAnswers,
    messages,
    skippedScaffold,
    agentSkills,
    preview: prepared.preview,
    receipt,
  };
};
