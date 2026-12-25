import type { SchemaAST, SchemaIssue } from "effect";

// Diagnostic provenance must not affect union flattening, identity, or JSON Schema.
const sources = new WeakMap<SchemaAST.AST, SchemaAST.AST>();
const expectations = new WeakMap<SchemaAST.AST, SchemaAST.AST>();
const slots = new WeakSet<SchemaAST.AST>();
const directiveValues = new WeakMap<SchemaAST.Union["types"], SchemaAST.AST>();
const semanticSites = new WeakMap<SchemaAST.Filter<unknown>["run"], SchemaAST.AST>();

export const recordSemanticSite = (filter: SchemaAST.Filter<unknown>, source: SchemaAST.AST): void => {
  semanticSites.set(filter.run, source);
};

export const isSemanticSite = (check: SchemaAST.Check<unknown>): boolean =>
  check._tag === "Filter" && semanticSites.has(check.run);

export const semanticSiteSource = (check: SchemaAST.Check<unknown>): SchemaAST.AST | undefined =>
  check._tag === "Filter" ? semanticSites.get(check.run) : undefined;

export const throughSemanticSite = (issue: SchemaIssue.Issue): SchemaIssue.Issue => {
  if (issue._tag === "Filter" && isSemanticSite(issue.filter)) return throughSemanticSite(issue.issue);
  if (issue._tag === "Composite" && issue.issues.length === 1) {
    const child = issue.issues[0];
    if (child?._tag === "Filter" && isSemanticSite(child.filter)) return throughSemanticSite(child.issue);
  }
  return issue;
};

export const recordAuthoringSource = (derived: SchemaAST.AST, source: SchemaAST.AST): void => {
  if (derived === source) return;
  sources.set(derived, source);
  if (expectations.has(source)) return;
  // Map-input declarations are always candidates; their record parser owns type failures.
  const fallback =
    source._tag === "Union" && typeof source.annotations?.message !== "string"
      ? source.types.find(
          (member) => member._tag === "Declaration" && member.annotations?.["lando/map-input"] === true,
        )
      : undefined;
  expectations.set(
    source,
    fallback?._tag === "Declaration" ? (fallback.typeParameters[0] ?? source) : source,
  );
};

export const authoringSource = (ast: SchemaAST.AST): SchemaAST.AST | undefined => sources.get(ast);

export const authoringExpectation = (ast: SchemaAST.AST): SchemaAST.AST =>
  expectations.get(sources.get(ast) ?? ast) ?? ast;

export const recordExpressionSlot = (ast: SchemaAST.AST): void => {
  slots.add(ast);
};

export const isExpressionSlot = (ast: SchemaAST.AST): boolean => slots.has(ast);

export const recordDirectiveUnion = (ast: SchemaAST.Union, value: SchemaAST.AST): void => {
  directiveValues.set(ast.types, value);
};

export const directiveValue = (ast: SchemaAST.Union): SchemaAST.AST | undefined =>
  directiveValues.get(ast.types);

export const PLAIN_TEXT_SLOT_REJECTION = "lando/authoring/plain-text-slot-rejection";

/** Identity of the `ExpressionCause` an expression slot refused a template for; diagnostics dedupe on it. */
export const EXPRESSION_CAUSE = "lando/authoring/expression-cause";
/** The remediation rendered for that cause. */
export const EXPRESSION_CAUSE_SUGGESTION = "lando/authoring/expression-cause-suggestion";

const plainTextAlternatives = new WeakSet<SchemaAST.Filter<string>["run"]>();

/** Marks the plain-text check of a string leaf that shares its union with an expression slot. */
export const recordPlainTextAlternative = (filter: SchemaAST.Filter<string>): void => {
  plainTextAlternatives.add(filter.run);
};

/**
 * An expression union alternative rejecting input its sibling owns: the slot
 * refusing plain text, or the plain-text leaf refusing a template. Neither
 * describes the authored value, so diagnostics skip both.
 */
export const isAuthoringAlternativeRejection = (issue: SchemaIssue.Issue): boolean => {
  switch (issue._tag) {
    case "InvalidValue":
      return issue.annotations?.[PLAIN_TEXT_SLOT_REJECTION] === true;
    case "Composite":
      return issue.issues.some(
        (child) => child._tag === "Filter" && plainTextAlternatives.has(child.filter.run),
      );
    default:
      return false;
  }
};
