import { join } from "node:path";
import { resolveUserDataRoot, withConfigRootResolution } from "@lando/engine/config/roots";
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
import { interruptOnAbort } from "../interrupt-on-abort";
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

const runInitBody = Effect.fn("InitApp.runWithSources")(function* (
  options: InitAppOptions & { readonly sources: SourceSession; readonly userDataRoot: string },
): Effect.fn.Return<InitAppResult, unknown, ProcessRunner> {
  const { prepared, manifest, directory, publicAnswers, appName, reviewEligible } =
    yield* prepareInitApp(options);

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

  if (prepared.conflicts[0] !== undefined) {
    const conflictPath = join(directory, prepared.conflicts[0]);
    return yield* Effect.fail(
      new InitTargetExistsError({
        message: `Init target already has a Landofile: ${conflictPath}`,
        path: conflictPath,
        remediation: "Remove the existing Landofile or choose a different directory.",
      }),
    );
  }

  if (options.privateFileAccess === undefined) {
    return yield* Effect.fail(
      new RecipeInitCommitError({
        message: "Private file access is unavailable for recipe initialization.",
        remediation: "Run initialization through the Lando runtime.",
        phase: "prepare",
        reason: "private-file-access-unavailable",
      }),
    );
  }

  let renderStarted = false;
  const result = yield* runRecipeInitPipeline(
    {
      prepared,
      journalRoot: () => options.userDataRoot,
      privateFileAccess: options.privateFileAccess,
    },
    (review) =>
      Effect.gen(function* () {
        const onPrepared = options.onPrepared;
        if (reviewEligible && onPrepared !== undefined) {
          yield* onPrepared(review);
        }
        yield* tree.start;
        renderStarted = true;
        yield* tree.startTask("render");
      }),
  ).pipe(
    Effect.onError(() =>
      renderStarted
        ? tree.failTask("render", "Render failed").pipe(Effect.andThen(tree.close("Initialization failed")))
        : Effect.void,
    ),
  );

  const messages = result.messages;
  const skippedScaffold = prepared.skippedScaffold;
  const receipt = result.receipt;

  yield* tree.completeTask(
    "render",
    `Rendered ${filesToWrite.length} ${filesToWrite.length === 1 ? "file" : "files"}`,
  );

  if (options.agentSkills !== true) {
    yield* tree.close(`Initialized ${appName}`);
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

  yield* tree.startTask("agentskills");
  const agentSkills: AgentSkillsResult = yield* installAgentSkills({ appRoot: directory }).pipe(
    Effect.onError(() =>
      tree
        .failTask("agentskills", "Agent skill installation failed")
        .pipe(Effect.andThen(tree.close("Initialization failed"))),
    ),
  );
  yield* tree.completeTask("agentskills", "Installed agent skills");
  yield* tree.close(`Initialized ${appName}`);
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
});

/**
 * Initialize an app. Opens one SourceSession spanning acquisition, parent/asset
 * resolution, preparation, and publication when `options.sources` is omitted.
 * Prefer an outer scoped session for hosts that already hold a store.
 */
export const initApp = Effect.fn("InitApp.run")(function* (options: InitAppOptions) {
  return yield* interruptOnAbort(
    Effect.gen(function* () {
      const paths = yield* Effect.serviceOption(PathsService);
      const userDataRoot =
        options.userDataRoot ??
        Option.getOrUndefined(paths)?.roots.userDataRoot ??
        (yield* withConfigRootResolution(resolveUserDataRoot));
      if (options.sources !== undefined) {
        return yield* runInitBody({ ...options, userDataRoot, sources: options.sources });
      }
      const store =
        options.recipeSourceStore ?? (yield* retainedRecipeSourceStore(options.registryUrl)).store;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const sources = yield* store.session.pipe(mapFailures((error) => mapSourceAcquisitionError(error)));
          return yield* runInitBody({ ...options, userDataRoot, sources });
        }),
      );
    }),
    options.signal,
  );
});
