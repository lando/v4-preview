import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { canonicalMissingAppRoot } from "@lando/engine/operations/app-mutation-lock";
import { type BatchOptions, makeManagedFileBatches } from "@lando/managed-file/batch";
import { mapFailures } from "@lando/sdk/command-result";
import { InitTargetExistsError } from "@lando/sdk/errors";
import type { ConfigTranslateDiagnostic, RecipeManifest } from "@lando/sdk/schema";
import type { ConfigTranslatorShape, RecipeDecomposerFactory } from "@lando/sdk/services";
import { Cause, Effect } from "effect";
import { makeRecipeLandofileEncoder } from "./init-pipeline/encoding.ts";
import { type RecipeInitBlockedError, RecipeInitCommitError } from "./init-pipeline/errors.ts";
import type { PreparedRecipeInit } from "./prepared-init.ts";
import { type RecipeInitReview, recipeInitReview } from "./prepared-init-types.ts";

export {
  RecipeInitBlockedError,
  RecipeInitCommitError,
} from "./init-pipeline/errors.ts";
export interface RecipeLandofilePreviewRequest {
  readonly manifest: RecipeManifest;
  readonly decomposer: RecipeDecomposerFactory;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly secretAnswers?: Readonly<Record<string, string>>;
  readonly appName: string;
  readonly appRoot?: string;
  readonly encoder: ConfigTranslatorShape;
}
export interface RecipeInitPipelineRequest extends BatchOptions {
  readonly prepared: PreparedRecipeInit;
}
export interface RecipeLandofilePreview {
  readonly text: string;
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
}
export type RecipeInitReceipt = Effect.Success<ReturnType<ReturnType<typeof makeManagedFileBatches>["run"]>>;
export interface RecipeInitPipelineResult {
  readonly landofilePath: string;
  readonly auxiliaryFiles: readonly string[];
  readonly backups: readonly string[];
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
  readonly messages: readonly string[];
  readonly receipt: RecipeInitReceipt;
}
export const previewRecipeLandofile = ({
  answers,
  ...request
}: RecipeLandofilePreviewRequest): Effect.Effect<RecipeLandofilePreview, RecipeInitBlockedError> =>
  makeRecipeLandofileEncoder(request).pipe(
    Effect.flatMap((encode) => encode(answers)),
    Effect.map(({ text, diagnostics }) => ({ text, diagnostics })),
  );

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
  const batches = makeManagedFileBatches(request);
  // Publish auxiliary files before the canonical Landofile so an interrupted init recovers cleanly.
  const orderedOutputs = [...plan.outputs.slice(1), ...plan.outputs.slice(0, 1)];
  const receipt = yield* batches
    .run({
      appRoot: plan.appRoot,
      operations: orderedOutputs.map(({ destination, content, mode }) => ({
        kind: "create",
        path: destination,
        content,
        mode,
      })),
      readConditions: [{ path: ".lando.ts", expectedBefore: { present: false } }],
    })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const journal = Cause.hasFails(cause)
            ? yield* batches.readJournal(plan.appRoot).pipe(Effect.orElseSucceed(() => null))
            : null;
          return yield* Effect.failCause(cause).pipe(
            mapFailures((error) => {
              const detail = error.detail ?? error.message;
              const remediation = plan.redact(error.remediation);
              return new RecipeInitCommitError({
                phase: error.phase,
                reason: error.reason,
                message: plan.redact(
                  `Recipe static publication failed (${error.phase}/${error.reason})${error.path === "" ? "" : ` at ${error.path}`}. ${detail} Published files were not rolled back.`,
                ),
                remediation,
                cause: { _tag: error._tag, reason: error.reason, message: plan.redact(detail), remediation },
                ...(journal === null ? {} : { transactionId: journal.id, transactionState: journal.state }),
              });
            }),
          );
        }),
      ),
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
