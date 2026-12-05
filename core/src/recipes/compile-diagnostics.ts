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
      if (collection === "configLayers" && typeof index === "number") {
        const layer = resolution.configLayers[index];
        if (layer !== undefined)
          return {
            ...issue,
            path: [...layer.prefix, ...rest],
            message:
              layer.declaration === requested
                ? issue.message
                : `Parent recipe '${layer.declaration.value.id}': ${issue.message}`,
          };
      }
      if (collection === "configLayers")
        return { ...issue, path: ["variants"], message: `Composed recipe variants: ${issue.message}` };
      if (collection === "files" || collection === "postInit")
        return { ...issue, message: `Composed ${collection}: ${issue.message}` };
      return issue;
    }),
  });
