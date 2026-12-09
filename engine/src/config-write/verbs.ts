import type { LandofileWriteValidationError } from "@lando/sdk/errors";
import type { ValidationIssue, ValidationIssuePath } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { captureCommandWarnings } from "../services/command-warnings.ts";
import {
  type ConfigDocument,
  persistMutation,
  resolveDocumentEffect as resolve,
  validateRevision,
} from "./document.ts";
import { setAtPath, unsetAtPath } from "./dot-path";
import { prepareConfigEdit } from "./prepare-edit";
import { selectedEntryRefusal } from "./selected-entry.ts";
import { parseConfigPath, resolveSetPath, resolveWriteTarget } from "./selector.ts";
import { parseTypedValue } from "./value-parse";
import { type ValueType, parseConfigValue, writeValidationErrorFromIssues } from "./write-core";
import {
  type DecodeAttempt,
  blockingIssues,
  failureRemediation,
  interpretationLabel,
  mergeAttemptIssues,
} from "./write-issues.ts";
import { authoredTreesEqual } from "./yaml-verify.ts";

export {
  type ConfigDocument,
  editorFailedError,
  landofileSyntax,
  noEditorError,
} from "./document.ts";
export { runEditVerb } from "./edit.ts";

type WritePathPolicy = (path: ValidationIssuePath) => LandofileWriteValidationError | undefined;

export const runSetVerb = Effect.fnUntraced(function* <
  D extends Result.Result<unknown, readonly ValidationIssue[]>,
  ERead,
  EWrite,
  EAfter = never,
  R = never,
  EParse = never,
>(
  input: ConfigDocument<D, ERead, EWrite, EAfter, R, EParse> & {
    readonly key: string;
    readonly checkPath?: WritePathPolicy;
    readonly raw: string;
    readonly type?: ValueType | undefined;
    readonly dryRun: boolean;
  },
) {
  const parsedPath = parseConfigPath(input.key, input.file, "set");
  const refusal = Result.isSuccess(parsedPath) ? input.checkPath?.(parsedPath.success) : undefined;
  if (refusal !== undefined) return yield* Effect.fail(refusal);
  const source = yield* input.readText;
  const tree = yield* resolve(input.syntax.parse(source));
  yield* Effect.fromResult(parsedPath);
  const target = yield* Effect.fromResult(resolveSetPath(tree, input.key, input.file));
  const { path } = target;
  const value = yield* Effect.fromResult(parseConfigValue(input.raw, input.type ?? "string", input.file));
  const interpretations = [{ next: setAtPath(tree, path, value), value }];
  if (input.type === undefined) {
    const parsed = parseTypedValue(input.raw, "yaml");
    if (Result.isSuccess(parsed) && typeof parsed.success !== "string") {
      interpretations.push({ next: setAtPath(tree, path, parsed.success), value: parsed.success });
    }
  }
  const renames = interpretations.map(({ next }) =>
    selectedEntryRefusal(target, { next, operation: "set" }, input),
  );
  const candidates = interpretations.filter((_, index) => renames[index] === undefined);
  if (candidates.length === 0 && renames[0] !== undefined) return yield* Effect.fail(renames[0]);
  const attempts: DecodeAttempt[] = [];
  let baseline: readonly ValidationIssue[] | undefined;
  for (const candidate of candidates) {
    const changed = !authoredTreesEqual(tree, candidate.next);
    const text = changed
      ? yield* prepareConfigEdit({ ...input, path, source, tree, next: candidate.next, operation: "set" })
      : source;
    const evaluated = yield* captureCommandWarnings(
      validateRevision(input, { text, tree: candidate.next }, "candidate"),
    );
    const decoded = evaluated.value;
    const remainingIssues = Result.isFailure(decoded) ? decoded.failure : [];
    if (Result.isFailure(decoded) && baseline === undefined) {
      const { value: original } = yield* captureCommandWarnings(
        validateRevision(input, { text: source, tree }, "baseline"),
      );
      baseline = Result.isFailure(original) ? original.failure : [];
    }
    const blocking = blockingIssues(remainingIssues, baseline ?? [], path);
    if (blocking.length === 0) {
      yield* persistMutation(input, {
        text,
        shouldWrite: changed && !input.dryRun,
        decoded,
        warnings: evaluated.warnings,
        omitted: evaluated.omitted,
      });
      return {
        key: input.key,
        value: candidate.value,
        changed,
        dryRun: input.dryRun,
        ...(remainingIssues.length > 0 ? { remainingIssues } : {}),
      };
    }
    attempts.push({ label: interpretationLabel(candidate.value), issues: blocking });
  }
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
  const issues = mergeAttemptIssues(reported);
  return yield* Effect.fail(
    writeValidationErrorFromIssues({
      file: input.file,
      path: input.key,
      issues,
      remediation: failureRemediation(reported, { key: input.key, path }, input.schema),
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
>(
  input: ConfigDocument<D, ERead, EWrite, EAfter, R, EParse> & {
    readonly key: string;
    readonly checkPath?: WritePathPolicy;
    readonly dryRun: boolean;
  },
) {
  const parsedPath = parseConfigPath(input.key, input.file);
  const refusal = Result.isSuccess(parsedPath) ? input.checkPath?.(parsedPath.success) : undefined;
  if (refusal !== undefined) return yield* Effect.fail(refusal);
  const source = yield* input.readText;
  const tree = yield* resolve(input.syntax.parse(source));
  yield* Effect.fromResult(parsedPath);
  const target = yield* Effect.fromResult(resolveWriteTarget(tree, input.key, input.file));
  const path = target._tag === "Resolved" ? target.path : undefined;
  const mutation = path === undefined ? { next: tree, changed: false } : unsetAtPath(tree, path);
  const rename =
    target._tag === "Resolved"
      ? selectedEntryRefusal(target, { next: mutation.next, operation: "unset" }, input)
      : undefined;
  if (rename !== undefined) return yield* Effect.fail(rename);
  // Validate what would actually be written, not a hypothetical removal of a required merged key.
  const text =
    mutation.changed && path !== undefined
      ? yield* prepareConfigEdit({ ...input, path, source, tree, next: mutation.next, operation: "unset" })
      : source;
  const evaluated = yield* captureCommandWarnings(
    validateRevision(input, { text, tree: mutation.next }, "candidate"),
  );
  const decoded = evaluated.value;
  const remainingIssues = Result.isFailure(decoded) ? decoded.failure : [];
  const original = Result.isFailure(decoded)
    ? (yield* captureCommandWarnings(validateRevision(input, { text: source, tree }, "baseline"))).value
    : decoded;
  const baseline = Result.isFailure(original) ? original.failure : [];
  const issues = blockingIssues(remainingIssues, baseline, path);
  if (issues.length > 0) {
    return yield* Effect.fail(
      writeValidationErrorFromIssues({
        file: input.file,
        issues,
        path: input.key,
      }),
    );
  }
  yield* persistMutation(input, {
    text,
    shouldWrite: !input.dryRun && mutation.changed,
    decoded,
    warnings: evaluated.warnings,
    omitted: evaluated.omitted,
  });
  return {
    key: input.key,
    changed: mutation.changed,
    dryRun: input.dryRun,
    ...(remainingIssues.length > 0 ? { remainingIssues } : {}),
  };
});
