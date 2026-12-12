import type {
  RecipeConfigLayer,
  RecipeContentDigest,
  RecipeFile,
  RecipeMessage,
  RecipeSource,
  RecipeSourceOption,
} from "@lando/sdk/schema";
import type { RecipeDeclaration } from "./manifest/origins";

export type RecipeTransportEvidence =
  | { readonly kind: "git"; readonly commit: string }
  | { readonly kind: "archive"; readonly digest: string };

export interface RecipeSourceEvidence {
  readonly contentDigest: RecipeContentDigest;
  readonly rawDigest?: RecipeContentDigest;
  readonly transport?: RecipeTransportEvidence;
}

export interface ResolvedRecipeDeclaration<Value> extends RecipeDeclaration<Value> {
  readonly evidence: RecipeSourceEvidence;
  readonly evaluation: "declarative" | "typescript";
}

export interface ResolvedAuthoredSource extends ResolvedRecipeDeclaration<RecipeSource> {
  readonly authoredYaml?: { readonly form: "plain-yaml"; readonly content: string };
}

export interface ResolvedRecipeEntry<Value> extends ResolvedRecipeDeclaration<Value> {
  readonly declaration: ResolvedAuthoredSource;
  readonly prefix: readonly ["files" | "messages", number];
}

export interface ResolvedRecipeSource {
  readonly sources: readonly ResolvedAuthoredSource[];
  readonly source: RecipeSource;
  /** Composed options in `source.options` order, each with the recipe that declared it. */
  readonly options: readonly {
    readonly value: RecipeSourceOption;
    readonly declaration: ResolvedAuthoredSource;
    readonly prefix: readonly ["options", string];
  }[];
  readonly files: readonly ResolvedRecipeEntry<RecipeFile>[];
  readonly messages: readonly ResolvedRecipeEntry<RecipeMessage>[];
  readonly configLayers: readonly {
    readonly value: RecipeConfigLayer;
    readonly declaration: ResolvedAuthoredSource;
    readonly prefix: readonly (string | number)[];
  }[];
  /** All sources are declarative; not evidence of published versions or migration edges. */
  readonly historyEligible: boolean;
}
