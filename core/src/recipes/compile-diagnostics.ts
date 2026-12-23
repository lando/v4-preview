import { sourceCoordinates } from "@lando/landofile/source-coordinates";
import { RecipeManifestValidationError } from "@lando/sdk/errors";
import type { RecipeSourceCompileError } from "@lando/sdk/recipes";
import type { ValidationIssue, ValidationIssuePath, ValidationIssueSource } from "@lando/sdk/schema";
import type { ResolvedAuthoredSource, ResolvedRecipeSource } from "./resolved-source-types.ts";

/** The composed declaration a compiler coordinate (`options.<name>`, `configLayers[n]`, ...) names. */
const declaredEntry = (resolution: ResolvedRecipeSource, [collection, key]: ValidationIssuePath) => {
  switch (collection) {
    case "options":
      return resolution.options.find(({ prefix }) => prefix[1] === key);
    case "configLayers":
      return typeof key === "number" ? resolution.configLayers[key] : undefined;
    case "files":
      return typeof key === "number" ? resolution.files[key] : undefined;
    case "messages":
      return typeof key === "number" ? resolution.messages[key] : undefined;
    default:
      return undefined;
  }
};

export const recipeSource = (
  declaration: ResolvedAuthoredSource,
  path: ValidationIssuePath,
): ValidationIssueSource => {
  const { origin } = declaration;
  switch (origin.kind) {
    case "bundled":
      return { layer: "recipe", recipe: declaration.value.id, path };
    case "directory":
      return { layer: "recipe", recipe: declaration.value.id, file: origin.file, path };
    default:
      return origin satisfies never;
  }
};

/** One composition of the chain, from its oldest recipe down to `resolution.source`, that did not compile. */
export interface CompositionFailure {
  readonly resolution: ResolvedRecipeSource;
  readonly error: RecipeSourceCompileError;
  /** Failed asset reads by the file's position in the composition. */
  readonly unreadable: ReadonlyMap<number, ValidationIssue>;
}

interface Finding {
  /** Place in the chain of the recipe that declares the failure, or whose addition causes it. */
  readonly order: number;
  readonly issue: ValidationIssue;
  /** The composed configuration failed as a whole, not one declared element. */
  readonly composed: boolean;
}

const located = (
  declaration: ResolvedAuthoredSource,
  issue: ValidationIssue,
  path: ValidationIssuePath,
): ValidationIssue => ({
  ...issue,
  path,
  source: recipeSource(declaration, path),
  ...(declaration.authoredYaml === undefined ? {} : sourceCoordinates(declaration.authoredYaml, path)),
});

const finding = (resolution: ResolvedRecipeSource, issue: ValidationIssue): Finding => {
  const entry = declaredEntry(resolution, issue.path);
  if (entry !== undefined)
    return {
      order: resolution.sources.indexOf(entry.declaration),
      issue: located(entry.declaration, issue, [...entry.prefix, ...issue.path.slice(2)]),
      composed: false,
    };
  const order = resolution.sources.length - 1;
  const path = issue.path[0] === "configLayers" ? ["variants"] : issue.path;
  const [only, ...others] = resolution.sources;
  if (only !== undefined && others.length === 0)
    return { order, issue: located(only, issue, path), composed: true };
  // The variant budget counts the whole chain, so it has no single declaring recipe.
  const message =
    issue.reason === "variant-budget" ? `Across all recipe variants, ${issue.message}` : issue.message;
  return { order, issue: { ...issue, path, message }, composed: true };
};

/**
 * Report every independent failure of a chain once, ancestors first. `failures` runs from the oldest
 * composition to the requested one. Each composition repeats its ancestors' elements and builds on
 * their configuration, so neither a repeated failure nor a composed check an ancestor failed is news.
 */
export const chainDiagnostic = (
  requested: ResolvedRecipeSource,
  failures: readonly CompositionFailure[],
): RecipeManifestValidationError => {
  const kept = new Map<string, Finding>();
  for (const { resolution, error, unreadable } of failures) {
    for (const compiled of error.issues) {
      const [section, index, field] = compiled.path;
      // The compiler reports a file it was given no digest for; the failed read is why.
      const unread = section === "files" && field === "dest" ? unreadable.get(Number(index)) : undefined;
      const found = finding(resolution, unread ?? compiled);
      const { path, reason, message } = found.issue;
      const key = JSON.stringify(found.composed ? [path, reason] : [found.order, path, reason, message]);
      if (!kept.has(key)) kept.set(key, found);
    }
  }
  const issues = [...kept.values()].sort((left, right) => left.order - right.order).map(({ issue }) => issue);
  const [first, ...rest] = issues;
  const remediation = failures[0]?.error.remediation;
  return new RecipeManifestValidationError({
    source: requested.source.id,
    message:
      first !== undefined && rest.length === 0
        ? first.message
        : `Recipe source is invalid (${issues.length} issues).`,
    ...(remediation === undefined ? {} : { remediation }),
    issues,
  });
};

/** Map one composition's compiler issues to their declaring recipes, ancestors first. */
export const compileDiagnostic = (resolution: ResolvedRecipeSource, error: RecipeSourceCompileError) =>
  chainDiagnostic(resolution, [{ resolution, error, unreadable: new Map() }]);
