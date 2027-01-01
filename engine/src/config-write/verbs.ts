import { mapFailures } from "@lando/sdk/command-result";
import type { LandofileWriteValidationError } from "@lando/sdk/errors";
import { emitLandofileYamlEither, isPlainRecord } from "@lando/sdk/landofile";
import {
  type ValidationIssue,
  type ValidationIssuePath,
  formatValidationIssuePath,
  validationIssue,
} from "@lando/sdk/schema";
import { REDACTED } from "@lando/sdk/secrets";
import { Effect, Result } from "effect";
import { captureCommandWarnings } from "../services/command-warnings.ts";
import { safeSetAffectedPaths } from "./definition-edit.ts";
import {
  type ConfigDocument,
  persistMutation,
  resolveDocumentEffect as resolve,
  validateWrite,
} from "./document.ts";
import { getAtPath, unsetAtPath } from "./dot-path.ts";
import { prepareConfigEdit } from "./prepare-edit";
import { selectedEntryRefusal } from "./selected-entry.ts";
import {
  type ConfigMasking,
  SelectionReader,
  parseConfigPath,
  resolveSetPath,
  resolveWriteTarget,
} from "./selector.ts";
import type { UnsupportedEdit } from "./unsupported-edit.ts";
import { type variantTarget, variantUnsetPath } from "./variant-target.ts";
import { replacementSuggestion } from "./write-advice.ts";
import { type ValueType, writeValidationErrorFromIssues } from "./write-core";
import { setCandidates, writeIntent, writePathRefusal } from "./write-intent";
import {
  type DecodeAttempt,
  failureRemediation,
  interpretationLabel,
  mergeAttemptIssues,
  redactDecodeAttempts,
  redactSerializationFailure,
  redactWriteRefusal,
} from "./write-issues.ts";
import { locateYamlEdit, readEditDocument } from "./yaml-locate";
import { canExcludeYamlSelection } from "./yaml-reference.ts";

export {
  type ConfigDocument,
  editorFailedError,
  landofileSyntax,
  noEditorError,
} from "./document.ts";
export { runEditVerb } from "./edit.ts";

type WritePathPolicy = (path: ValidationIssuePath) => LandofileWriteValidationError | undefined;

interface WriteSelection<D, A> {
  readonly key: string;
  readonly dryRun: boolean;
  readonly selectTarget?: typeof variantTarget;
  readonly checkPath?: WritePathPolicy;
  readonly project?: (decoded: D, path: ValidationIssuePath) => A;
}

export const runSetVerb = Effect.fnUntraced(function* <
  D extends Result.Result<unknown, readonly ValidationIssue[]>,
  ERead,
  EWrite,
  EAfter = never,
  R = never,
  EParse = never,
  A = never,
>(
  input: ConfigDocument<D, ERead, EWrite, EAfter, R, EParse> &
    WriteSelection<D, A> & {
      readonly raw: string;
      readonly checkedValue?: unknown;
      readonly type?: ValueType | undefined;
      /** The raw text came from a file or stdin and must not be echoed. */
      readonly redactValue?: boolean | undefined;
      readonly masking?: ConfigMasking;
    },
) {
  const parsedPath = parseConfigPath(input.key, input.file, "set");
  const refusal = Result.isSuccess(parsedPath) ? writePathRefusal([parsedPath.success], input) : undefined;
  if (refusal !== undefined) return yield* Effect.fail(refusal);
  const source = yield* input.readText;
  const tree = yield* resolve(input.syntax.parse(source));
  const requested = yield* Effect.fromResult(parsedPath);
  const selection =
    input.selectTarget &&
    (yield* input.selectTarget(tree, requested, { key: input.key, file: input.file, source }));
  const key = selection?.key ?? input.key;
  const target = yield* Effect.fromResult(resolveSetPath(tree, key, input.file));
  const document = readEditDocument(source, input.syntax.policy);
  const withoutSelection = (path: ValidationIssuePath) => {
    if (Result.isFailure(document)) return undefined;
    if (getAtPath(tree, path) === undefined) return source;
    if (document.success.anchors.size !== 0 && !canExcludeYamlSelection(document.success, path))
      return undefined;
    const { changed, next } = unsetAtPath(tree, path);
    if (!changed || !isPlainRecord(next)) return undefined;
    const comparison = emitLandofileYamlEither(next);
    return Result.isSuccess(comparison) ? comparison.success : undefined;
  };
  const attemptSet = Effect.fnUntraced(function* (path: ValidationIssuePath, preview: boolean) {
    const issueTarget = { file: input.file, key: input.key, path };
    const denied = input.checkPath?.(path);
    if (denied) return yield* Effect.fail(denied);
    const candidates = yield* Effect.fromResult(
      setCandidates(document, { ...input, tree, path, policy: input.syntax.policy }, target),
    );
    const attempts: DecodeAttempt[] = [];
    let baseline: readonly ValidationIssue[] | undefined;
    let alias: (Omit<UnsupportedEdit, "suggestion"> & { readonly suggestion: string }) | undefined;
    for (const candidate of candidates) {
      const { changed, paths, definition } = candidate;
      if (changed && !preview && Result.isSuccess(document) && document.success.anchors.size) {
        const located = locateYamlEdit(document.success, path, "set", true);
        if (
          Result.isFailure(located) &&
          located.failure.reason === "anchor-or-alias" &&
          located.failure.suggestion
        ) {
          alias = { ...located.failure, suggestion: located.failure.suggestion(input) };
          continue;
        }
      }
      const pathRefusal = writePathRefusal(paths, input);
      if (pathRefusal)
        return yield* Effect.fail(
          input.redactValue ? redactWriteRefusal(pathRefusal, issueTarget) : pathRefusal,
        );
      const text = changed
        ? yield* prepareConfigEdit({
            ...input,
            path,
            source,
            tree,
            next: candidate.next,
            definition,
            document,
            operation: "set",
          })
        : source;
      const evaluated = yield* validateWrite(
        input,
        {
          original: { text: source, tree },
          candidate: { text, tree: candidate.next },
          paths: [path, ...paths],
          ...(input.redactValue && {
            redactDiagnostics: { path, comparisonText: () => withoutSelection(path) },
          }),
        },
        baseline,
      );
      const { remainingIssues, blocking } = evaluated;
      baseline = evaluated.baseline;
      if (blocking.length === 0) {
        const changedPaths = paths.map(formatValidationIssuePath);
        const affectedPaths = input.redactValue
          ? safeSetAffectedPaths(paths, path, candidate.value)
          : changedPaths;
        yield* persistMutation(input, {
          text,
          shouldWrite: changed && !input.dryRun && !preview,
          ...evaluated,
          indexedWarningSelectors: input.redactValue,
          warnings: [...evaluated.warnings, ...(selection?.warnings ?? [])],
        });
        return Result.succeed({
          key,
          value: input.redactValue ? REDACTED : (yield* SelectionReader)(candidate.next, path, input.masking),
          changed,
          affectedPaths,
          ...(input.redactValue && { changedPaths }),
          dryRun: input.dryRun,
          ...(input.project && { projection: input.project(evaluated.decoded, path) }),
          ...(remainingIssues.length > 0 ? { remainingIssues } : {}),
        });
      }
      attempts.push({ label: interpretationLabel(candidate.value), issues: blocking });
    }
    if (alias) return Result.fail(alias);
    const kindAccepted = attempts.filter(
      (attempt) =>
        !attempt.issues.some(
          (issue) =>
            issue.kind === "type" &&
            issue.path.length === path.length &&
            path.every((segment, index) => segment === issue.path[index]),
        ),
    );
    const reported = kindAccepted.length > 0 ? kindAccepted : attempts;
    const visible = input.redactValue ? redactDecodeAttempts(reported, path) : reported;
    return yield* Effect.fail(
      writeValidationErrorFromIssues({
        file: input.file,
        path: input.key,
        issues: mergeAttemptIssues(visible),
        remediation: failureRemediation(visible, issueTarget, input.schema),
      }),
    );
  });
  const setPath = (path: ValidationIssuePath, preview: boolean) => {
    const attempt = attemptSet(path, preview);
    return input.redactValue
      ? attempt.pipe(
          mapFailures((error) =>
            redactSerializationFailure(error, { file: input.file, key: input.key, path }),
          ),
        )
      : attempt;
  };
  const result = yield* setPath(target.path, false);
  if (Result.isSuccess(result)) return result.success;
  const { definitionPath: path } = result.failure;
  const trial = path && (yield* captureCommandWarnings(Effect.result(setPath(path, true))));
  const suggestion =
    path && trial && Result.isSuccess(trial.value) && Result.isSuccess(trial.value.success)
      ? replacementSuggestion(input, path, input.type ?? "infer")
      : result.failure.suggestion;
  return yield* Effect.fail(
    writeValidationErrorFromIssues({
      file: input.file,
      path: input.key,
      issues: [
        {
          ...validationIssue(result.failure.path, result.failure.message, suggestion),
          reason: result.failure.reason,
        },
      ],
      remediation: `${suggestion} The file was left unchanged.`,
    }),
  );
});

export const runUnsetVerb = Effect.fnUntraced(function* <
  D extends Result.Result<unknown, readonly ValidationIssue[]>,
  ERead,
  EWrite,
  EAfter = never,
  R = never,
  EParse = never,
  A = never,
>(input: ConfigDocument<D, ERead, EWrite, EAfter, R, EParse> & WriteSelection<D, A>) {
  const parsedPath = parseConfigPath(input.key, input.file);
  const refusal = Result.isSuccess(parsedPath) ? writePathRefusal([parsedPath.success], input) : undefined;
  if (refusal !== undefined) return yield* Effect.fail(refusal);
  const source = yield* input.readText;
  const tree = yield* resolve(input.syntax.parse(source));
  const requested = yield* Effect.fromResult(parsedPath);
  const selection =
    input.selectTarget &&
    (yield* input.selectTarget(tree, requested, { key: input.key, file: input.file, source }));
  const key = selection?.key ?? input.key;
  const target = yield* Effect.fromResult(resolveWriteTarget(tree, key, input.file));
  const path =
    target._tag !== "Resolved"
      ? undefined
      : key === input.key
        ? target.path
        : variantUnsetPath(tree, target.path);
  const document = readEditDocument(source, input.syntax.policy);
  const mutation =
    path === undefined
      ? { next: tree, changed: false, definition: false, paths: [] }
      : yield* Effect.fromResult(
          writeIntent(
            document,
            { ...input, key, tree, path, policy: input.syntax.policy },
            { operation: "unset" },
          ),
        );
  const pathRefusal = writePathRefusal(mutation.paths, input);
  if (pathRefusal) return yield* Effect.fail(pathRefusal);
  const rename =
    target._tag === "Resolved"
      ? selectedEntryRefusal(target, { next: mutation.next, operation: "unset" }, input)
      : undefined;
  if (rename !== undefined) return yield* Effect.fail(rename);
  // Validate what would actually be written, not a hypothetical removal of a required merged key.
  const text =
    mutation.changed && path !== undefined
      ? yield* prepareConfigEdit({
          ...input,
          key,
          path,
          source,
          tree,
          next: mutation.next,
          definition: mutation.definition,
          document,
          operation: "unset",
        })
      : source;
  const evaluated = yield* validateWrite(input, {
    original: { text: source, tree },
    candidate: { text, tree: mutation.next },
    paths: path ? [path, ...mutation.paths] : [],
  });
  const { remainingIssues, blocking: issues } = evaluated;
  if (issues.length > 0) {
    return yield* Effect.fail(
      writeValidationErrorFromIssues({
        file: input.file,
        issues,
        path: key,
      }),
    );
  }
  yield* persistMutation(input, {
    text,
    shouldWrite: !input.dryRun && mutation.changed,
    ...evaluated,
    warnings: [...evaluated.warnings, ...(selection?.warnings ?? [])],
  });
  return {
    key,
    changed: mutation.changed,
    affectedPaths: mutation.paths.map(formatValidationIssuePath),
    dryRun: input.dryRun,
    ...(input.project && path && { projection: input.project(evaluated.decoded, path) }),
    ...(remainingIssues.length > 0 ? { remainingIssues } : {}),
  };
});
