import { Schema } from "effect";

import { ExpressionNode } from "../expressions/ast.ts";
import { LandofileLayer } from "./landofile-reference.ts";
import { RecipeContentDigest, RecipeOptionValue, RecipeProducer } from "./recipe-identity.ts";
import { RecipeOptionType } from "./recipe-option.ts";

export { RecipeOptionType } from "./recipe-option.ts";

const metadata = (identifier: string, description: string) => ({
  identifier,
  title: identifier,
  description,
});

/** Auxiliary file a recipe writes, recorded as metadata and digest only. */
export const RecipeSnapshotAsset = Schema.Struct({
  dest: Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
    description: "App-relative destination the recipe writes.",
  }),
  digest: RecipeContentDigest.annotate({ description: "SHA-256 of the asset content." }),
  mode: Schema.optionalKey(
    Schema.String.annotate({ description: "Recorded file mode, when the recipe sets one." }),
  ),
  template: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "Whether the asset is rendered from a template." }),
  ),
}).annotate(metadata("RecipeSnapshotAsset", "Metadata and digest for one recipe-authored auxiliary file."));
export type RecipeSnapshotAsset = typeof RecipeSnapshotAsset.Type;

/**
 * The serialized expression tree a snapshot renders. It is wrapped in a named
 * carrier so the recursive expression grammar is referenced once and never
 * inlined into every schema that embeds a snapshot.
 */
export const RecipeSnapshotTemplate = Schema.Struct({
  expression: ExpressionNode.annotate({
    identifier: "ExpressionNode",
    title: "ExpressionNode",
    description: "Serialized expression tree whose only data scope is the merged options.",
  }),
}).annotate(metadata("RecipeSnapshotTemplate", "Carrier for one snapshot's serialized expression tree."));
export type RecipeSnapshotTemplate = typeof RecipeSnapshotTemplate.Type;

/**
 * Everything needed to re-render a recipe version's authoring output without
 * running recipe code: its exact identity, the options it accepts, their
 * defaults, one serialized expression tree, and its asset inventory.
 */
export const RecipeSnapshot = Schema.Struct({
  identity: RecipeProducer.annotate({ description: "Exact versioned producer this snapshot describes." }),
  optionTypes: Schema.Record(Schema.String, RecipeOptionType).annotate({
    description: "Serializable descriptor for every persistable option.",
  }),
  defaults: Schema.Record(Schema.String, RecipeOptionValue).annotate({
    description: "Default value for each option at this version.",
  }),
  template: RecipeSnapshotTemplate.annotate({
    description: "One serialized expression tree whose only data scope is the merged options.",
  }),
  assets: Schema.Array(RecipeSnapshotAsset).annotate({
    description: "Auxiliary files this version writes, as metadata and digests.",
  }),
}).annotate(
  metadata("RecipeSnapshot", "Inert declarative data that renders one recipe version's authoring output."),
);
export type RecipeSnapshot = typeof RecipeSnapshot.Type;

/** The declarative operations a migration edge may declare. */
export const RecipeHunkKind = Schema.Literals([
  "option-default",
  "add",
  "remove",
  "rename",
  "replace",
]).annotate(metadata("RecipeHunkKind", "Declarative migration operation kind."));
export type RecipeHunkKind = typeof RecipeHunkKind.Type;

/** How analysis resolved one hunk against the current file. */
export const RecipeHunkClassification = Schema.Literals([
  "already-satisfied",
  "selected",
  "retained-option",
  "blocking",
]).annotate(metadata("RecipeHunkClassification", "Resolution class assigned to one migration hunk."));
export type RecipeHunkClassification = typeof RecipeHunkClassification.Type;

const HUNK_ID_PATTERN = /^hunk-[0-9a-f]{24}$/;

const hunkIdField = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(HUNK_ID_PATTERN, {
      toJsonSchema: () => ({ pattern: HUNK_ID_PATTERN.source }),
    }),
  ),
).annotate({
  description: "Stable id derived from producer family, edge endpoints, layer, kind, and canonical path.",
});

const hunkLayerField = LandofileLayer.annotate({
  description: "Layer that owns the target path; a lower layer never edits a higher-layer value.",
});

const hunkPathField = Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
  description: "Canonical dotted path this hunk targets.",
});

const OptionDefaultHunk = Schema.Struct({
  id: hunkIdField,
  kind: Schema.Literal("option-default").annotate({ description: "Option-default change discriminator." }),
  layer: hunkLayerField,
  path: hunkPathField,
  old: RecipeOptionValue.annotate({ description: "Default this version replaced." }),
  new: RecipeOptionValue.annotate({ description: "Default this version introduces." }),
});

const AddHunk = Schema.Struct({
  id: hunkIdField,
  kind: Schema.Literal("add").annotate({ description: "Structural add discriminator." }),
  layer: hunkLayerField,
  path: hunkPathField,
  new: Schema.Unknown.annotate({ description: "Authoring value the target must hold after the edge." }),
});

const RemoveHunk = Schema.Struct({
  id: hunkIdField,
  kind: Schema.Literal("remove").annotate({ description: "Structural remove discriminator." }),
  layer: hunkLayerField,
  path: hunkPathField,
  old: Schema.Unknown.annotate({ description: "Authoring value the target must hold before the edge." }),
});

const RenameHunk = Schema.Struct({
  id: hunkIdField,
  kind: Schema.Literal("rename").annotate({ description: "Structural rename discriminator." }),
  layer: hunkLayerField,
  path: hunkPathField,
  old: Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
    description: "Canonical path before the rename.",
  }),
  new: Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
    description: "Canonical path after the rename.",
  }),
});

const ReplaceHunk = Schema.Struct({
  id: hunkIdField,
  kind: Schema.Literal("replace").annotate({ description: "Structural replace discriminator." }),
  layer: hunkLayerField,
  path: hunkPathField,
  old: Schema.Unknown.annotate({ description: "Authoring value the target must hold before the edge." }),
  new: Schema.Unknown.annotate({ description: "Authoring value the target must hold after the edge." }),
});

/**
 * One declared edit inside a migration edge. Every hunk names its owning layer
 * and carries enough before/after context to render a deterministic diff and
 * decide whether the target is still untouched.
 */
export const RecipeMigrationHunk = Schema.Union([
  OptionDefaultHunk,
  AddHunk,
  RemoveHunk,
  RenameHunk,
  ReplaceHunk,
]).annotate(metadata("RecipeMigrationHunk", "One declarative edit inside a recipe migration edge."));
export type RecipeMigrationHunk = typeof RecipeMigrationHunk.Type;

/**
 * One edge between two exact versioned producer identities. Both endpoints ship
 * a full snapshot so the renderer derives the old and new authoring output from
 * the user's current options instead of trusting a single frozen fragment.
 */
export const RecipeMigration = Schema.Struct({
  from: RecipeProducer.annotate({ description: "Exact versioned identity this edge migrates away from." }),
  to: RecipeProducer.annotate({ description: "Exact versioned identity this edge migrates to." }),
  fromSnapshot: RecipeSnapshot.annotate({
    description: "Renderable snapshot for the edge source version.",
  }),
  toSnapshot: RecipeSnapshot.annotate({ description: "Renderable snapshot for the edge target version." }),
  hunks: Schema.Array(RecipeMigrationHunk).annotate({
    description: "Ordered declared edits, validated against the rendered snapshot diff.",
  }),
}).annotate(metadata("RecipeMigration", "One declarative migration edge between two recipe versions."));
export type RecipeMigration = typeof RecipeMigration.Type;

/**
 * True when serialized migration data carries a callable value. Manifests
 * describe edits as data; a function smuggled through a runtime object is
 * rejected before any snapshot renders.
 */
export const hasCallableApply = (raw: unknown): boolean => {
  const seen = new Set<object>();
  const visit = (value: unknown): boolean => {
    if (typeof value === "function") return true;
    if (value === null || typeof value !== "object") return false;
    if (seen.has(value)) return false;
    seen.add(value);
    return Object.values(value).some(visit);
  };
  return visit(raw);
};
