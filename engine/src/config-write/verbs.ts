import type { LandofileWriteValidationError } from "@lando/sdk/errors";
import { type ValidationIssue, type ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import {
  type ConfigDocument,
  persistMutation,
  resolveDocumentEffect as resolve,
  validateWrite,
} from "./document.ts";
import { getAtPath } from "./dot-path.ts";
import { selectedEntryRefusal } from "./selected-entry.ts";
import { parseConfigPath, resolveSetPath, resolveWriteTarget } from "./selector.ts";
import { parseTypedValue } from "./value-parse.ts";
import { type ValueType, parseConfigValue, writeValidationErrorFromIssues } from "./write-core.ts";
import {
  type DecodeAttempt,
  failureRemediation,
  interpretationLabel,
  mergeAttemptIssues,
} from "./write-issues.ts";
import { authoredTreesEqual, changedLocations, editYamlDocument } from "./yaml-edit.ts";

export {
  type ConfigDocument,
  editorFailedError,
  landofileSyntax,
  noEditorError,
} from "./document.ts";
export { runEditVerb } from "./edit.ts";

type WritePathPolicy = (path: ValidationIssuePath) => LandofileWriteValidationError | undefined;

const writePathRefusal = (
  paths: readonly ValidationIssuePath[],
  input: {
    readonly key: string;
    readonly file: string;
    readonly checkPath?: WritePathPolicy;
  },
): LandofileWriteValidationError | undefined => {
  for (const path of paths) {
    const index = path.indexOf("<<");
    if (index >= 0) {
      const message =
        "`<<` is a YAML merge key; to change a merged value, set the key on the mapping that merges it or edit the anchor definition.";
      return writeValidationErrorFromIssues({
        file: input.file,
        path: input.key,
        issues: [{ reason: "tag-or-merge-key", path: path.slice(0, index + 1), message }],
        remediation: message,
      });
    }
    const refusal = input.checkPath?.(path);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
};

const parseSetValues = (
  raw: string,
  type: ValueType | undefined,
  file: string,
): Result.Result<readonly unknown[], LandofileWriteValidationError> => {
  const primary = parseConfigValue(raw, type ?? "string", file);
  if (Result.isFailure(primary)) return Result.fail(primary.failure);
  const values: unknown[] = [primary.success];
  if (type === undefined) {
    const parsed = parseTypedValue(raw, "yaml");
    if (Result.isSuccess(parsed) && typeof parsed.success !== "string") values.push(parsed.success);
  }
  return Result.succeed(values);
};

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
  const earlyRefusal = Result.isSuccess(parsedPath)
    ? writePathRefusal([parsedPath.success], input)
    : undefined;
  if (earlyRefusal !== undefined) return yield* Effect.fail(earlyRefusal);
  const source = yield* input.readText;
  const tree = yield* resolve(input.syntax.parse(source));
  yield* Effect.fromResult(parsedPath);
  const target = yield* Effect.fromResult(resolveSetPath(tree, input.key, input.file));
  const { path } = target;
  const denied = input.checkPath?.(path);
  if (denied !== undefined) return yield* Effect.fail(denied);

  const values = yield* Effect.fromResult(parseSetValues(input.raw, input.type, input.file));
  const before = getAtPath(tree, path);

  const attempts: DecodeAttempt[] = [];
  let baseline: readonly ValidationIssue[] | undefined;
  let editRefusal: LandofileWriteValidationError | undefined;
  let renameRefusal: LandofileWriteValidationError | undefined;

  for (const value of values) {
    const changed = !authoredTreesEqual(before, value);
    let text = source;
    let nextTree: Record<string, unknown> = tree;
    let paths: readonly ValidationIssuePath[] = [];

    if (changed) {
      const edited = yield* Effect.result(
        editYamlDocument({
          source,
          tree,
          path,
          operation: "set",
          value,
          file: input.file,
          key: input.key,
          configCommand: input.configCommand,
          syntax: input.syntax,
        }),
      );
      if (Result.isFailure(edited)) {
        editRefusal ??= edited.failure;
        continue;
      }
      text = edited.success.text;
      nextTree = edited.success.nextTree;
      const rename = selectedEntryRefusal(target, { next: nextTree, operation: "set" }, input);
      if (rename !== undefined) {
        renameRefusal ??= rename;
        continue;
      }
      paths = changedLocations(tree, nextTree, { before, after: getAtPath(nextTree, path) });
      const pathRefusal = writePathRefusal(paths, input);
      if (pathRefusal !== undefined) return yield* Effect.fail(pathRefusal);
    }

    const evaluated = yield* validateWrite(
      input,
      {
        original: { text: source, tree },
        candidate: { text, tree: nextTree },
        paths: [path, ...paths],
      },
      baseline,
    );
    const { remainingIssues, blocking } = evaluated;
    baseline = evaluated.baseline;
    if (blocking.length === 0) {
      yield* persistMutation(input, {
        text,
        shouldWrite: changed && !input.dryRun,
        ...evaluated,
      });
      return {
        key: input.key,
        value,
        changed,
        affectedPaths: paths.map(formatValidationIssuePath),
        dryRun: input.dryRun,
        ...(remainingIssues.length > 0 ? { remainingIssues } : {}),
      };
    }
    attempts.push({ label: interpretationLabel(value), issues: blocking });
  }

  if (attempts.length === 0 && renameRefusal !== undefined) return yield* Effect.fail(renameRefusal);
  if (attempts.length === 0 && editRefusal !== undefined) return yield* Effect.fail(editRefusal);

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
  const earlyRefusal = Result.isSuccess(parsedPath)
    ? writePathRefusal([parsedPath.success], input)
    : undefined;
  if (earlyRefusal !== undefined) return yield* Effect.fail(earlyRefusal);
  const source = yield* input.readText;
  const tree = yield* resolve(input.syntax.parse(source));
  yield* Effect.fromResult(parsedPath);
  const target = yield* Effect.fromResult(resolveWriteTarget(tree, input.key, input.file));
  const path = target._tag === "Resolved" ? target.path : undefined;

  const before = path === undefined ? undefined : getAtPath(tree, path);
  let text = source;
  let nextTree: Record<string, unknown> = tree;
  let changed = false;
  let paths: readonly ValidationIssuePath[] = [];

  if (path !== undefined && before !== undefined) {
    const edited = yield* editYamlDocument({
      source,
      tree,
      path,
      operation: "unset",
      file: input.file,
      key: input.key,
      configCommand: input.configCommand,
      syntax: input.syntax,
    });
    text = edited.text;
    nextTree = edited.nextTree;
    changed = !authoredTreesEqual(tree, nextTree);
    if (changed) {
      paths = changedLocations(tree, nextTree, { before, after: getAtPath(nextTree, path) });
      const pathRefusal = writePathRefusal(paths, input);
      if (pathRefusal !== undefined) return yield* Effect.fail(pathRefusal);
      if (target._tag === "Resolved") {
        const rename = selectedEntryRefusal(target, { next: nextTree, operation: "unset" }, input);
        if (rename !== undefined) return yield* Effect.fail(rename);
      }
    }
  }

  const evaluated = yield* validateWrite(input, {
    original: { text: source, tree },
    candidate: { text, tree: nextTree },
    paths: path ? [path, ...paths] : [],
  });
  const { remainingIssues, blocking: issues } = evaluated;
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
    shouldWrite: !input.dryRun && changed,
    ...evaluated,
  });
  return {
    key: input.key,
    changed,
    affectedPaths: paths.map(formatValidationIssuePath),
    dryRun: input.dryRun,
    ...(remainingIssues.length > 0 ? { remainingIssues } : {}),
  };
});
