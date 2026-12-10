import type { RecipeFile } from "@lando/sdk/schema";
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
  const options = new Map<string, ResolvedRecipeSource["options"][number]>();
  const files = new Map<string, ResolvedRecipeEntry<RecipeFile>>();
  for (const declaration of ordered) {
    for (const [name, option] of Object.entries(declaration.value.options ?? {})) {
      if ("drop" in option) options.delete(name);
      else options.set(name, { value: option, declaration, prefix: ["options", name] });
    }
    for (const [index, file] of (declaration.value.files ?? []).entries()) {
      if ("drop" in file) files.delete(file.dest);
      else {
        const { origin, evaluation, evidence } = declaration;
        files.set(file.dest, {
          origin,
          evaluation,
          evidence,
          value: file,
          declaration,
          prefix: ["files", index],
        });
      }
    }
  }
  const messages = ordered.flatMap((declaration) =>
    (declaration.value.messages ?? []).map(
      (message, index): ResolvedRecipeEntry<typeof message> => ({
        origin: declaration.origin,
        evaluation: declaration.evaluation,
        evidence: declaration.evidence,
        value: message,
        declaration,
        prefix: ["messages", index],
      }),
    ),
  );
  const { extends: _extends, ...metadata } = child.value;
  return {
    sources: ordered,
    source: {
      ...metadata,
      options: Object.fromEntries([...options].map(([name, { value }]) => [name, value])),
      files: [...files.values()].map(({ value }) => value),
      messages: messages.map(({ value }) => value),
    },
    options: [...options.values()],
    files: [...files.values()],
    messages,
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
