import { SchemaAST as AST, type Schema } from "effect";

/**
 * `binding` is a value that can hold a reference anywhere in its text, `grant` a list entry that is
 * one whole reference, and `lowered-command` command text.
 */
export type SecretReferenceSiteKind = "binding" | "grant" | "lowered-command";

const SchemaSecretReferenceSiteAnnotationId = "lando/schema/SecretReferenceSite" as const;

export const admitsSecretReference = <S extends Schema.Top>(
  schema: S,
  kind: SecretReferenceSiteKind,
): S["Rebuild"] => schema.annotate({ [SchemaSecretReferenceSiteAnnotationId]: kind });

const siteKind = (value: unknown): SecretReferenceSiteKind | undefined =>
  value === "binding" || value === "grant" || value === "lowered-command" ? value : undefined;

export const getSecretReferenceSite = (ast: AST.AST): SecretReferenceSiteKind | undefined =>
  siteKind(ast.annotations?.[SchemaSecretReferenceSiteAnnotationId]) ??
  siteKind(AST.resolve(ast)?.[SchemaSecretReferenceSiteAnnotationId]) ??
  siteKind(ast.context?.annotations?.[SchemaSecretReferenceSiteAnnotationId]);
