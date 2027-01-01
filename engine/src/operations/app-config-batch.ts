import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError, LandofileWriteValidationError } from "@lando/sdk/errors";
import { type ValidationIssuePath, formatValidationIssuePath, validationIssue } from "@lando/sdk/schema";
import { REDACTED } from "@lando/sdk/secrets";
import { Effect, Result } from "effect";
import type { AppConfigTarget } from "../config-write/app-config-file.ts";
import { prepareBatchEdit } from "../config-write/batch-edit.ts";
import { parseBatchInput } from "../config-write/batch-input.ts";
import { persistMutation, validateWrite } from "../config-write/document.ts";
import { mutateConfig } from "../config-write/mutation.ts";
import { captureCommandWarnings } from "../services/command-warnings.ts";
import { appConfigDocument, appConfigStore } from "./app-config-write-document.ts";
import { checkBatchRecipeOptions } from "./recipe-options.ts";

const invalidCandidate = (
  file: string,
  targets: readonly ValidationIssuePath[],
  path?: ValidationIssuePath,
) => {
  const index =
    path === undefined ? -1 : targets.findIndex((target) => target.every((part, i) => path[i] === part));
  const message = "The combined settings failed Landofile validation.";
  return new LandofileWriteValidationError({
    file,
    message,
    issues: [validationIssue(index < 0 ? [] : ["entry", index], message)],
    remediation: "Check the selectors and literal values together. The file was left unchanged.",
  });
};

export const setAppConfigBatch = Effect.fnUntraced(function* (
  target: AppConfigTarget,
  source: string,
  dryRun: boolean,
) {
  const { file } = target;
  // A stale publication retries with fresh document bytes and the original input.
  const entries = yield* parseBatchInput(source, file);
  return yield* mutateConfig(appConfigStore(target, "set"), { verb: "set", dryRun }, (attempt) =>
    Effect.gen(function* () {
      const document = appConfigDocument(target, attempt, { verb: "set" });
      const text = yield* document.readText;
      const tree = yield* document.syntax.parse(text);
      const candidate = yield* prepareBatchEdit({ ...document, source: text, tree, entries });
      const { targets, paths, changedIndexes } = candidate;
      const locations = [...targets, ...paths];
      // Candidate diagnostics and warnings can contain both input values and selectors.
      const evaluated = yield* validateWrite(
        { ...document, dryRun },
        {
          original: { text, tree },
          candidate,
          paths: locations,
          redactDiagnostics: { path: [], comparisonText: () => undefined },
        },
      ).pipe(
        mapFailures((error) =>
          error instanceof HostApprovalRequiredError ? error : invalidCandidate(file, targets),
        ),
      );
      const blocking = evaluated.blocking[0];
      if (blocking) return yield* invalidCandidate(file, targets, blocking.path);
      if (locations.some(([root]) => root === "recipe")) {
        const checked = yield* captureCommandWarnings(
          checkBatchRecipeOptions(
            { appRoot: target.root, targetFile: file, content: candidate.text },
            Result.isSuccess(evaluated.decoded) ? evaluated.decoded.success : undefined,
            candidate.tree,
            locations,
          ),
        ).pipe(mapFailures(() => invalidCandidate(file, targets)));
        if (checked.value !== undefined) return yield* invalidCandidate(file, targets, checked.value);
      }
      const changed = changedIndexes.length > 0;
      yield* persistMutation(document, {
        text: candidate.text,
        shouldWrite: changed && !dryRun,
        decoded: evaluated.decoded,
        remainingIssues: evaluated.remainingIssues.map(() =>
          validationIssue(
            [],
            "A pre-existing Landofile issue remains. Run lando app:config:lint for details.",
          ),
        ),
        omitted: evaluated.omitted,
      });
      return {
        subcommand: "set" as const,
        key: REDACTED,
        value: REDACTED,
        filePath: file,
        changed,
        dryRun,
        affectedPaths: changedIndexes.map((index) => `entry[${index}]`),
        changedPaths: paths.map(formatValidationIssuePath),
        remainingIssues: evaluated.remainingIssues,
      };
    }),
  );
});
