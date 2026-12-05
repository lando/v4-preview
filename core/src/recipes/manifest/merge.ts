import type { RecipeFile, RecipeSource } from "@lando/sdk/schema";
import type {
  ResolvedAuthoredSource,
  ResolvedRecipeEntry,
  ResolvedRecipeSource,
} from "../resolved-source-types";

/** Compose declarations, not compiled manifests. Config semantics belong to the SDK compiler. */
export const composeRecipeSources = (
  sources: readonly ResolvedAuthoredSource[],
  child: ResolvedAuthoredSource,
): ResolvedRecipeSource => {
  const ordered = [...sources, child];
  const options = new Map<string, NonNullable<RecipeSource["options"]>[string]>();
  const files = new Map<string, ResolvedRecipeEntry<RecipeFile>>();
  for (const declaration of ordered) {
    for (const [name, option] of Object.entries(declaration.value.options ?? {})) {
      if ("drop" in option) options.delete(name);
      else options.set(name, option);
    }
    for (const [index, file] of (declaration.value.files ?? []).entries()) {
      if ("drop" in file) files.delete(file.dest);
      else
        files.set(file.dest, {
          value: file,
          origin: declaration.origin,
          evidence: declaration.evidence,
          evaluation: declaration.evaluation,
          declaration,
          prefix: ["files", index],
        });
    }
  }
  const postInit = ordered.flatMap((declaration) =>
    (declaration.value.postInit ?? []).map(
      (action, index): ResolvedRecipeEntry<typeof action> => ({
        ...declaration,
        value: action,
        declaration,
        prefix: ["postInit", index],
      }),
    ),
  );
  const { extends: _extends, ...metadata } = child.value;
  return {
    sources: ordered,
    source: {
      ...metadata,
      options: Object.fromEntries(options),
      files: [...files.values()].map(({ value }) => value),
      postInit: postInit.map(({ value }) => value),
    },
    files: [...files.values()],
    postInit,
    configLayers: ordered.flatMap((declaration) => [
      { value: { config: declaration.value.config }, declaration, prefix: [] },
      ...(declaration.value.variants ?? []).map((variant, index) => ({
        value: variant,
        declaration,
        prefix: ["variants", index],
      })),
    ]),
    historyEligible: ordered.every(({ evaluation }) => evaluation === "declarative"),
  };
};
