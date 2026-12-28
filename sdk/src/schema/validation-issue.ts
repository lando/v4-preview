import { Schema, SchemaIssue } from "effect";
import {
  EXPRESSION_CAUSE,
  EXPRESSION_CAUSE_SUGGESTION,
  authoringSource,
  directiveValue,
  isSemanticSite,
} from "./authoring-issue-metadata.ts";
import { applyRenamedConfigKey } from "./renamed-keys.ts";
import { validationExpectation } from "./validation-expectation.ts";
import { schemaIssueKind } from "./validation-issue-kind.ts";
import {
  authoringNonCandidate,
  directiveIssue,
  directivePayloadIssues,
  expectationIssue,
  propertyKeyPath,
  propertyNames,
  valueAt,
} from "./validation-issue-projection.ts";
import { ValidationIssue, type ValidationIssuePath } from "./validation-issue-schema.ts";
import { suggestionForUnknownKey } from "./validation-key-suggestion.ts";
import {
  diagnosticUnionCandidates,
  selectByContainer,
  selectByKeyPresence,
  unionValueMessage,
} from "./validation-union.ts";

export { renamedConfigKey } from "./renamed-keys.ts";
export {
  ConfigSelectorSegment,
  formatValidationIssueLine,
  formatValidationIssuePath,
  parseConfigSelector,
  parseValidationIssuePath,
} from "./validation-issue-path.ts";
export { ValidationIssue, ValidationIssuePath, ValidationIssueSource } from "./validation-issue-schema.ts";
export { closestKeys, suggestionForUnknownKey } from "./validation-key-suggestion.ts";

export const validationIssue = (
  path: ValidationIssuePath,
  message: string,
  suggestion?: string,
): ValidationIssue => (suggestion === undefined ? { path, message } : { path, message, suggestion });

export interface SchemaValidationIssueOptions {
  readonly fallback?: string;
  readonly extraAllowedKeys?: (path: ValidationIssuePath) => readonly string[];
  /** Whose renamed keys to name the replacement for; `landofile` by default. */
  readonly renamedKeys?: "landofile" | "config" | "none";
  /** The decoded input, used for union selection and JSON-kind classification. */
  readonly input?: unknown;
}

/** Diagnostic leaf retaining the issue category and Standard Schema property-key path. */
export const SchemaIssueLeaf = Schema.Struct({
  _tag: Schema.Literals(["Unexpected", "Missing", "Type"]),
  path: Schema.Array(Schema.PropertyKey),
  message: Schema.String,
  suggestion: Schema.optionalKey(Schema.String),
  reason: ValidationIssue.fields.reason,
  kind: ValidationIssue.fields.kind,
});
export type SchemaIssueLeaf = typeof SchemaIssueLeaf.Type;

/** A leaf plus the identity of the expression cause behind it, which never leaves this projection. */
type ProjectedLeaf = SchemaIssueLeaf & { readonly cause?: string };

// Competing union members, or a property plus a matching pattern key, that report
// the same issue at the same path describe one defect. Expression slots name their
// defect by cause, so arms that word one cause differently still report it once.
const distinctLeaves = (leaves: ReadonlyArray<ProjectedLeaf>): ReadonlyArray<ProjectedLeaf> => {
  const seen = new Set<string>();
  return leaves.filter((leaf) => {
    const key = JSON.stringify([
      leaf._tag,
      leaf.path.map(String),
      ...(leaf.cause === undefined ? [leaf.message, leaf.suggestion] : [leaf.cause]),
      leaf.kind,
      leaf.reason,
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * A key every union member rejects is wrong whichever member the author meant, so only what all members
 * agree on is worth reporting. Otherwise each member would also list the keys it alone misses or refuses.
 */
const sharedUnionLeaves = (
  members: ReadonlyArray<ReadonlyArray<ProjectedLeaf>>,
): ReadonlyArray<ProjectedLeaf> => {
  const key = (leaf: ProjectedLeaf) => JSON.stringify([leaf._tag, leaf.path.map(String)]);
  const all = members.flat();
  const [first = [], ...rest] = members.map((leaves) => new Set(leaves.map(key)));
  const shared = new Set([...first].filter((leaf) => rest.every((member) => member.has(leaf))));
  return rest.length > 0 && all.some((leaf) => leaf._tag === "Unexpected" && shared.has(key(leaf)))
    ? [...shared].flatMap((id) => {
        const same = all.filter((leaf) => key(leaf) === id);
        return same.find(({ suggestion }) => suggestion !== undefined) ?? same[0] ?? [];
      })
    : all;
};

/** The identity and remediation of the cause an expression slot attached, if any. */
const expressionCauseFields = (issue: SchemaIssue.Issue): Pick<ProjectedLeaf, "cause" | "suggestion"> => {
  if (issue._tag !== "InvalidValue") return {};
  const cause = issue.annotations?.[EXPRESSION_CAUSE];
  const suggestion = issue.annotations?.[EXPRESSION_CAUSE_SUGGESTION];
  return typeof cause === "string" && typeof suggestion === "string" ? { cause, suggestion } : {};
};

/** Flatten diagnostics, hiding authoring-only alternatives and synthetic directive payload paths. */
const schemaIssueLeavesInner = (
  issue: SchemaIssue.Issue,
  path: ReadonlyArray<PropertyKey> = [],
  options?: SchemaValidationIssueOptions,
): ReadonlyArray<ProjectedLeaf> => {
  const walk = (child: SchemaIssue.Issue) => schemaIssueLeavesInner(child, path, options);
  const kind = schemaIssueKind(
    issue,
    options !== undefined && Object.hasOwn(options, "input")
      ? { input: valueAt(options.input, path) }
      : undefined,
  );
  const classification = kind === undefined ? {} : { kind };
  const unionLeaves = (children: readonly SchemaIssue.Issue[], candidateKind = kind) =>
    distinctLeaves(
      sharedUnionLeaves(selectByKeyPresence(children, valueAt(options?.input, path)).map(walk)),
    ).map((leaf) => {
      if (leaf.path.length !== path.length || leaf.kind === "key-name") return leaf;
      const { kind: _kind, ...rest } = leaf;
      return { ...rest, ...(candidateKind === undefined ? {} : { kind: candidateKind }) };
    });
  switch (issue._tag) {
    case "Pointer":
      return schemaIssueLeavesInner(issue.issue, [...path, ...issue.path], options);
    case "Encoding":
      return walk(issue.issue);
    case "Composite":
      return distinctLeaves(issue.issues.flatMap(walk));
    case "AnyOf": {
      const input =
        options !== undefined && Object.hasOwn(options, "input") ? valueAt(options.input, path) : issue.input;
      const shapeCandidates = selectByContainer(issue.issues, input);
      const value = directiveValue(issue.ast);
      if (value !== undefined) {
        const directives = issue.issues.filter(directiveIssue);
        if (directives.length > 0) return directives.flatMap(directivePayloadIssues).flatMap(walk);
        const children = shapeCandidates.filter((child) => !authoringNonCandidate(child));
        return children.length === 0 ? walk(expectationIssue(value, issue)) : children.flatMap(walk);
      }
      const resolveReason = (authoringSource(issue.ast) ?? issue.ast).annotations?.[
        "lando/union-failure-reason"
      ];
      const summarize = (message: string): readonly ProjectedLeaf[] => {
        const reason: unknown =
          typeof resolveReason === "function"
            ? resolveReason(
                options !== undefined && Object.hasOwn(options, "input")
                  ? valueAt(options.input, path, true)
                  : input,
              )
            : undefined;
        return [
          {
            _tag: "Type",
            path,
            message,
            ...classification,
            ...(typeof reason === "string" ? { reason } : {}),
          },
        ];
      };
      if (authoringSource(issue.ast) !== undefined) {
        const children = shapeCandidates.filter((child) => !authoringNonCandidate(child));
        const candidates = diagnosticUnionCandidates(issue.ast, children);
        const message = unionValueMessage(issue.ast, candidates);
        if (message !== undefined) return summarize(message);
        const attempted = new SchemaIssue.AnyOf(issue.ast, candidates, issue.input, {
          reportInput: SchemaIssue.hasInput(issue),
        });
        return candidates.length === 0
          ? walk(expectationIssue(issue.ast, issue))
          : unionLeaves(
              candidates,
              schemaIssueKind(
                attempted,
                options !== undefined && Object.hasOwn(options, "input")
                  ? { input: valueAt(options.input, path) }
                  : undefined,
              ),
            );
      }
      const message = unionValueMessage(issue.ast, shapeCandidates);
      if (message !== undefined) return summarize(message);
      if (shapeCandidates.length > 0) return unionLeaves(shapeCandidates);
      break;
    }
    case "InvalidType":
      if (authoringSource(issue.ast) !== undefined) return walk(expectationIssue(issue.ast, issue));
      break;
    case "Filter": {
      const reason = issue.filter.annotations?.["lando/issue-reason"];
      const semantic = isSemanticSite(issue.filter);
      if (
        semantic ||
        (SchemaIssue.defaultCheckHook(issue) === undefined && issue.issue._tag !== "InvalidValue")
      ) {
        return walk(issue.issue).map((leaf) => ({
          ...leaf,
          ...(semantic || leaf.kind === "key-name" ? {} : { kind: "value" }),
          ...(leaf.reason === undefined && typeof reason === "string" ? { reason } : {}),
        }));
      }
      break;
    }
    case "UnexpectedKey":
    case "MissingKey":
    case "InvalidValue":
    case "Forbidden":
    case "OneOf":
      break;
    default:
      return issue satisfies never;
  }
  const normalizedPath = propertyKeyPath(path);
  if (issue._tag === "InvalidType" || issue._tag === "AnyOf") {
    return [{ _tag: "Type", path, message: validationExpectation(issue.ast), ...classification }];
  }
  const unknownKey = normalizedPath.at(-1);
  const reason = (
    issue._tag === "Filter"
      ? issue.filter.annotations
      : issue._tag === "InvalidValue"
        ? issue.annotations
        : undefined
  )?.["lando/issue-reason"];
  const suggestion =
    issue._tag === "UnexpectedKey" && typeof unknownKey === "string"
      ? suggestionForUnknownKey(unknownKey, [
          ...propertyNames(issue.ast),
          ...(options?.extraAllowedKeys?.(normalizedPath) ?? []),
        ])
      : undefined;
  return SchemaIssue.makeFormatterStandardSchemaV1()(issue).issues.map((formatted) => ({
    _tag: issue._tag === "UnexpectedKey" ? "Unexpected" : issue._tag === "MissingKey" ? "Missing" : "Type",
    path,
    message: formatted.message,
    ...classification,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(suggestion === undefined ? {} : { suggestion }),
    ...expressionCauseFields(issue),
  }));
};

/** Flatten diagnostics, applying removed-key renames once at the root walk. */
export const schemaIssueLeaves = (
  issue: SchemaIssue.Issue,
  path: ReadonlyArray<PropertyKey> = [],
  options?: SchemaValidationIssueOptions,
): ReadonlyArray<SchemaIssueLeaf> =>
  distinctLeaves(
    schemaIssueLeavesInner(issue, path, options).map((leaf) =>
      options?.renamedKeys === "none"
        ? leaf
        : applyRenamedConfigKey(leaf, valueAt(options?.input, leaf.path), options?.renamedKeys),
    ),
  ).map(({ cause: _cause, ...leaf }) => leaf);

/** Standard Schema V1 path and message, plus a closest-key suggestion for unexpected keys. */
export const validationIssuesFromSchemaIssue = (
  issue: SchemaIssue.Issue,
  options?: SchemaValidationIssueOptions,
): readonly ValidationIssue[] => {
  return schemaIssueLeaves(issue, [], options).map(({ _tag, path, ...leaf }) => ({
    ...leaf,
    path: propertyKeyPath(path),
  }));
};

export const validationIssuesFromCause = (
  cause: unknown,
  options?: SchemaValidationIssueOptions,
): readonly ValidationIssue[] => {
  if (Schema.isSchemaError(cause)) return validationIssuesFromSchemaIssue(cause.issue, options);
  const message = cause instanceof Error ? cause.message : (options?.fallback ?? "Invalid value.");
  return [{ path: [], message }];
};
