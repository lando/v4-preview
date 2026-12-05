import { RecipeManifestValidationError } from "@lando/sdk/errors";
import type { RecipeSourceCompileError } from "@lando/sdk/recipes";
import type { ResolvedAuthoredSource, ResolvedRecipeSource } from "./resolved-source-types.ts";

const composedEntry = (
  resolution: ResolvedRecipeSource,
  collection: string | number | undefined,
  index: number,
) => {
  switch (collection) {
    case "configLayers":
      return resolution.configLayers[index];
    case "files":
      return resolution.files[index];
    case "postInit":
      return resolution.postInit[index];
    default:
      return undefined;
  }
};

export const compileDiagnostic = (
  resolution: ResolvedRecipeSource,
  error: RecipeSourceCompileError,
  requested: ResolvedAuthoredSource | undefined = resolution.sources.at(-1),
) =>
  new RecipeManifestValidationError({
    source: resolution.source.id,
    message: error.message,
    remediation: error.remediation,
    issues: error.issues.map((issue) => {
      const [collection, index, ...rest] = issue.path;
      const entry = typeof index === "number" ? composedEntry(resolution, collection, index) : undefined;
      if (entry !== undefined)
        return {
          ...issue,
          path: [...entry.prefix, ...rest],
          message:
            entry.declaration === requested
              ? issue.message
              : `Parent recipe '${entry.declaration.value.id}': ${issue.message}`,
        };
      if (error.reason === "variant-budget" && collection === "configLayers" && index === undefined)
        return { ...issue, path: ["variants"], message: `Across all recipe variants, ${issue.message}` };
      return issue;
    }),
  });
