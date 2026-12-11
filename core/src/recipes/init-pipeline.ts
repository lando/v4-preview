import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { canonicalMissingAppRoot } from "@lando/engine/operations/app-mutation-lock";
import { mapFailures } from "@lando/sdk/command-result";
import { InitTargetExistsError } from "@lando/sdk/errors";
import type { ConfigTranslateDiagnostic, RecipeManifest } from "@lando/sdk/schema";
import type { ConfigTranslatorShape, RecipeDecomposerFactory } from "@lando/sdk/services";
import { Effect } from "effect";
import { type ExclusiveCreateReceipt, createContainedFiles } from "../services/atomic-file-writes.ts";
import { encodeRecipeLandofile } from "./init-pipeline/encoding.ts";
import { type RecipeInitBlockedError, RecipeInitCommitError } from "./init-pipeline/errors.ts";
import type { PreparedRecipeInit } from "./prepared-init.ts";
import { type RecipeInitReview, recipeInitReview } from "./prepared-init-types.ts";

export {
  RecipeInitBlockedError,
  RecipeInitCommitError,
} from "./init-pipeline/errors.ts";
export { prepareRecipeInit } from "./prepared-init.ts";

export interface RecipeLandofilePreviewRequest {
  readonly manifest: RecipeManifest;
  readonly decomposer: RecipeDecomposerFactory;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly secretAnswers?: Readonly<Record<string, string>>;
  readonly appName: string;
  readonly appRoot?: string;
  readonly encoder: ConfigTranslatorShape;
}
export interface RecipeInitPipelineRequest {
  readonly prepared: PreparedRecipeInit;
}
export interface RecipeLandofilePreview {
  readonly text: string;
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
}
export type RecipeInitReceipt = ExclusiveCreateReceipt;
export interface RecipeInitPipelineResult {
  readonly landofilePath: string;
  readonly auxiliaryFiles: readonly string[];
  readonly backups: readonly string[];
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
  readonly messages: readonly string[];
  readonly receipt: RecipeInitReceipt;
}
export const previewRecipeLandofile = (
  request: RecipeLandofilePreviewRequest,
): Effect.Effect<RecipeLandofilePreview, RecipeInitBlockedError> =>
  Effect.map(encodeRecipeLandofile(request), ({ text, diagnostics }) => ({ text, diagnostics }));

export const runRecipeInitPipeline = Effect.fn("RecipeInitPipeline.run")(function* <E = never, R = never>(
  request: RecipeInitPipelineRequest,
  onPrepared?: (review: RecipeInitReview) => Effect.Effect<void, E, R>,
) {
  const plan = request.prepared;
  const landofilePath = join(plan.appRoot, ".lando.yml");
  const conflict = plan.conflicts[0];
  if (conflict !== undefined)
    return yield* Effect.fail(
      new InitTargetExistsError({
        message: "Init target already has a Landofile.",
        path: join(plan.appRoot, conflict),
        remediation: "Remove the existing Landofile or choose a different directory.",
      }),
    );
  if (onPrepared !== undefined) yield* onPrepared(recipeInitReview(plan));
  yield* Effect.yieldNow;
  const destinationChanged = new RecipeInitCommitError({
    phase: "prepare",
    reason: "path",
    message: "The initialization destination changed during preparation.",
    remediation: "Restore the destination parent and retry initialization.",
  });
  const anchor = yield* Effect.tryPromise({
    try: () => lstat(plan.destinationAnchor.path),
    catch: () => destinationChanged,
  });
  if (
    !anchor.isDirectory() ||
    anchor.isSymbolicLink() ||
    anchor.dev !== plan.destinationAnchor.dev ||
    anchor.ino !== plan.destinationAnchor.ino
  )
    return yield* Effect.fail(destinationChanged);
  const root = yield* canonicalMissingAppRoot(plan.appRoot).pipe(mapFailures(() => destinationChanged));
  if (root !== plan.appRoot) return yield* Effect.fail(destinationChanged);
  yield* Effect.tryPromise({
    try: () => mkdir(plan.appRoot, { recursive: true }),
    catch: () =>
      new RecipeInitCommitError({
        phase: "prepare",
        reason: "io",
        message: "Could not create the initialization destination.",
        remediation: "Check destination permissions before retrying initialization.",
      }),
  });
  const receipt = yield* createContainedFiles({
    appRoot: plan.appRoot,
    files: plan.outputs.map(({ destination, content, mode }) => ({
      path: destination,
      content,
      mode,
    })),
    absentPaths: [".lando.ts"],
  }).pipe(
    mapFailures((error) => {
      const detail = error.message;
      const remediation = plan.redact(error.remediation);
      return new RecipeInitCommitError({
        phase: error.phase,
        reason: error.reason,
        message: plan.redact(
          `Recipe static publication failed (${error.phase}/${error.reason})${error.path === "" ? "" : ` at ${error.path}`}. ${detail} Published files were not rolled back.`,
        ),
        remediation,
        cause: { _tag: error._tag, reason: error.reason, message: plan.redact(detail), remediation },
      });
    }),
  );
  const auxiliaryFiles = plan.outputs.slice(1).map(({ destination }) => join(plan.appRoot, destination));
  return {
    landofilePath,
    auxiliaryFiles,
    backups: receipt.backups.map((path) => join(plan.appRoot, path)),
    diagnostics: plan.diagnostics,
    messages: plan.messages,
    receipt,
  } satisfies RecipeInitPipelineResult;
});
