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
    case "postInit":
      return typeof key === "number" ? resolution.postInit[key] : undefined;
    default:
      return undefined;
  }
};

const recipeSource = (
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

export const compileDiagnostic = (resolution: ResolvedRecipeSource, error: RecipeSourceCompileError) =>
  new RecipeManifestValidationError({
    source: resolution.source.id,
    message: error.message,
    remediation: error.remediation,
    issues: error.issues.map((issue) => {
      const entry = declaredEntry(resolution, issue.path);
      if (entry !== undefined) {
        const path = [...entry.prefix, ...issue.path.slice(2)];
        return { ...issue, path, source: recipeSource(entry.declaration, path) };
      }
      if (error.reason === "variant-budget" && issue.path.length === 1 && issue.path[0] === "configLayers")
        return { ...issue, path: ["variants"], message: `Across all recipe variants, ${issue.message}` };
      return issue;
    }),
  });
