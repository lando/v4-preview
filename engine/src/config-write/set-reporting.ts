import { mapFailures } from "@lando/sdk/command-result";
import { emitLandofileYamlEither, isPlainRecord } from "@lando/sdk/landofile";
import { type ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import { type Effect, Result } from "effect";
import { getAtPath, unsetAtPath } from "./dot-path.ts";
import type { ConfigSchemaName } from "./key-schema.ts";
import { writeValidationErrorFromIssues } from "./write-core.ts";
import { type WritePathPolicy, writePathRefusal } from "./write-intent.ts";
import {
  type DecodeAttempt,
  failureRemediation,
  mergeAttemptIssues,
  redactDecodeAttempts,
  redactSerializationFailure,
} from "./write-issues.ts";
import type { readEditDocument } from "./yaml-locate.ts";
import { canExcludeYamlSelection } from "./yaml-reference.ts";

interface SetReportTarget {
  readonly file: string;
  readonly key: string;
  readonly path: ValidationIssuePath;
  readonly schema?: ConfigSchemaName | undefined;
  readonly checkPath?: WritePathPolicy;
  readonly redactValue?: boolean | undefined;
}

interface OriginalRevision {
  readonly source: string;
  readonly tree: Record<string, unknown>;
  readonly document: ReturnType<typeof readEditDocument>;
}

const comparisonWithoutValue = ({ source, tree, document }: OriginalRevision, path: ValidationIssuePath) => {
  if (Result.isFailure(document)) return undefined;
  if (getAtPath(tree, path) === undefined) return source;
  if (document.success.anchors.size !== 0 && !canExcludeYamlSelection(document.success, path))
    return undefined;
  const { changed, next } = unsetAtPath(tree, path);
  if (!changed || !isPlainRecord(next)) return undefined;
  const comparison = emitLandofileYamlEither(next);
  return Result.isSuccess(comparison) ? comparison.success : undefined;
};

const suppliedMappingKeys = (value: unknown) => {
  const keys = new Set<string>();
  const pending = [value];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const part = pending.pop();
    if ((!Array.isArray(part) && !isPlainRecord(part)) || seen.has(part)) continue;
    seen.add(part);
    if (Array.isArray(part)) {
      for (const child of part) pending.push(child);
    } else {
      for (const [key, child] of Object.entries(part)) {
        keys.add(key);
        pending.push(child);
      }
    }
  }
  return keys;
};

interface SetEditPaths {
  readonly paths: readonly ValidationIssuePath[];
  readonly definition: boolean;
  readonly value: unknown;
}

const reportPaths = (selected: ValidationIssuePath, { paths, definition, value }: SetEditPaths) => {
  // App lint still needs exact paths to match findings from the saved revision.
  const changedPaths = paths.map(formatValidationIssuePath);
  if (!definition || paths.every((path) => path.every((part, index) => part === selected[index])))
    return { changedPaths, affectedPaths: changedPaths };

  // A YAML merge can propagate supplied mapping keys into selectors outside the requested path.
  const keys = suppliedMappingKeys(value);
  const visible = new Set<string>();
  for (const [index, path] of paths.entries()) {
    if (path.length === 0) continue;
    let prefix = 0;
    while (prefix < path.length && path[prefix] === selected[prefix]) prefix++;
    const sensitive = path.findIndex(
      (key, position) => position >= prefix && typeof key === "string" && keys.has(key),
    );
    const precise = changedPaths[index];
    if (sensitive < 0 && precise !== undefined) visible.add(precise);
    if (sensitive > 0) visible.add(formatValidationIssuePath(path.slice(0, sensitive)));
  }
  return { changedPaths, affectedPaths: [...visible] };
};

/** Receipts never include the supplied value. Only diagnostics distinguish positional input from file or stdin. */
export const setReporting = (target: SetReportTarget, original: OriginalRevision) => {
  const { path, redactValue } = target;
  return {
    redactDiagnostics: redactValue
      ? { path, comparisonText: () => comparisonWithoutValue(original, path) }
      : undefined,
    indexedWarningSelectors: redactValue === true && target.schema === "LandofileShape",
    checkPropagatedPaths: (paths: readonly ValidationIssuePath[]) =>
      writePathRefusal(paths, target, redactValue ? path : undefined),
    sanitizeFailures: <A, E, R>(attempt: Effect.Effect<A, E, R>) =>
      redactValue ? attempt.pipe(mapFailures((error) => redactSerializationFailure(error, target))) : attempt,
    decodeFailure: (attempts: readonly DecodeAttempt[]) => {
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
      const visible = redactValue ? redactDecodeAttempts(reported, path) : reported;
      return writeValidationErrorFromIssues({
        file: target.file,
        path: target.key,
        issues: mergeAttemptIssues(visible),
        remediation: failureRemediation(visible, target, target.schema),
      });
    },
    paths: (edit: SetEditPaths) => reportPaths(path, edit),
  };
};
