import { sourceCoordinates } from "@lando/landofile/source-coordinates";
import { RecipeManifestValidationError } from "@lando/sdk/errors";
import type { RecipeSourceCompileError } from "@lando/sdk/recipes";
import type { ValidationIssuePath, ValidationIssueSource } from "@lando/sdk/schema";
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

/** Map each compiler issue to its declaring recipe, ordering issues by that recipe's place in the chain. */
export const compileDiagnostic = (resolution: ResolvedRecipeSource, error: RecipeSourceCompileError) => {
  const mapped = error.issues.map((issue) => {
    const entry = declaredEntry(resolution, issue.path);
    if (entry !== undefined) {
      const path = [...entry.prefix, ...issue.path.slice(2)];
      const { authoredYaml } = entry.declaration;
      return {
        order: resolution.sources.indexOf(entry.declaration),
        issue: {
          ...issue,
          path,
          source: recipeSource(entry.declaration, path),
          ...(authoredYaml === undefined ? {} : sourceCoordinates(authoredYaml, path)),
        },
      };
    }
    // The variant budget counts the whole chain, so it has no single declaring recipe.
    if (issue.reason === "variant-budget" && issue.path.length === 1 && issue.path[0] === "configLayers")
      return {
        order: -1,
        issue: { ...issue, path: ["variants"], message: `Across all recipe variants, ${issue.message}` },
      };
    return { order: -1, issue };
  });
  return new RecipeManifestValidationError({
    source: resolution.source.id,
    message: error.message,
    remediation: error.remediation,
    issues: mapped.sort((left, right) => left.order - right.order).map(({ issue }) => issue),
  });
};
