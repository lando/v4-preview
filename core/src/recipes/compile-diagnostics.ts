import { RecipeManifestValidationError } from "@lando/sdk/errors";
import type { RecipeSourceCompileError } from "@lando/sdk/recipes";
import type { ResolvedAuthoredSource, ResolvedRecipeSource } from "./resolved-source-types.ts";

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
      if (typeof index === "number") {
        const entry =
          collection === "configLayers"
            ? resolution.configLayers[index]
            : collection === "files"
              ? resolution.files[index]
              : collection === "postInit"
                ? resolution.postInit[index]
                : undefined;
        if (entry !== undefined)
          return {
            ...issue,
            path: [...entry.prefix, ...rest],
            message:
              entry.declaration === requested
                ? issue.message
                : `Parent recipe '${entry.declaration.value.id}': ${issue.message}`,
          };
      }
      if (error.reason === "variant-budget" && collection === "configLayers" && index === undefined)
        return { ...issue, path: ["variants"], message: `Across all recipe variants, ${issue.message}` };
      return issue;
    }),
  });
