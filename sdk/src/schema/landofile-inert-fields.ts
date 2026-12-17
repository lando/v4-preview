import { Schema, type SchemaAST } from "effect";
import { LandofileRecipeField } from "./recipe-provenance.ts";

// ============================================================================
// Root Landofile fields whose values are recorded data, never expression sites.
// ============================================================================

const SchemaInertValueAnnotationId = "lando/schema/InertLandofileValue" as const;

// Skipping expression processing here does not skip structural validation.
export const LandofileInertFields = {
  recipe: Schema.optionalKey(
    LandofileRecipeField.annotate({
      description:
        "Recipe id, or inert object-form provenance recording the producing recipe and its merged options.",
    }),
  ).annotateKey({ [SchemaInertValueAnnotationId]: true }),
};
export type LandofileInertField = keyof typeof LandofileInertFields;

export const isInertLandofileValue = (ast: SchemaAST.AST): boolean =>
  ast.context?.annotations?.[SchemaInertValueAnnotationId] === true;
