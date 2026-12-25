import type { ValidationIssue } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { captureCommandWarnings } from "../services/command-warnings.ts";
import {
  type ConfigDocument,
  editorFailedError,
  noEditorError,
  persistMutation,
  resolveDocumentEffect,
} from "./document.ts";
import type { EditorRunResult } from "./editor.ts";
import { writeValidationErrorFromIssues } from "./write-core.ts";
import { originalIssueSelector } from "./write-issues.ts";

export const runEditVerb = Effect.fnUntraced(function* <
  D extends Result.Result<unknown, readonly ValidationIssue[]>,
  ERead,
  EWrite,
  EAfter = never,
  R = never,
  EParse = never,
  EEditor = never,
>(
  input: ConfigDocument<D, ERead, EWrite, EAfter, R, EParse> & {
    readonly dryRun: boolean;
    readonly openEditor?: ((source: string) => Effect.Effect<EditorRunResult, EEditor, R>) | undefined;
  },
) {
  const source = yield* input.readText;
  if (input.openEditor === undefined) return yield* Effect.fail(noEditorError(input.file));
  const edited = yield* input.openEditor(source);
  switch (edited.kind) {
    case "no-editor":
      return yield* Effect.fail(noEditorError(input.file));
    case "failed":
      return yield* Effect.fail(
        editorFailedError(
          input.file,
          edited.reason,
          `Resolve the editor error and retry \`${input.configCommand} edit\`. The file was left unchanged.`,
        ),
      );
    case "edited": {
      const evaluated = yield* captureCommandWarnings(
        Effect.gen(function* () {
          return input.validateText === undefined
            ? yield* resolveDocumentEffect(
                input.decode(yield* resolveDocumentEffect(input.syntax.parse(edited.content))),
              )
            : yield* resolveDocumentEffect(input.validateText(edited.content));
        }),
      );
      const decoded = evaluated.value;
      if (Result.isFailure(decoded)) {
        // The original may be malformed. A failed lookup must never replace the buffer's diagnostics.
        const tree = decoded.failure.some((issue) => issue.displayPath !== undefined)
          ? yield* resolveDocumentEffect(input.syntax.parse(source)).pipe(
              Effect.orElseSucceed(() => undefined),
            )
          : undefined;
        return yield* Effect.fail(
          writeValidationErrorFromIssues({
            file: input.file,
            issues: decoded.failure.map((issue) => originalIssueSelector(issue, tree, input.file)),
          }),
        );
      }
      const changed = edited.content !== source;
      yield* persistMutation(input, {
        text: edited.content,
        shouldWrite: changed && !input.dryRun,
        decoded,
        warnings: evaluated.warnings,
        omitted: evaluated.omitted,
      });
      return { changed, valid: true as const, dryRun: input.dryRun };
    }
    default:
      return edited satisfies never;
  }
});
