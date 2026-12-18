import { SchemaAST as AST, type Schema } from "effect";

export type SecretReferenceSiteKind = "binding" | "lowered-command";

const SchemaSecretReferenceSiteAnnotationId = "lando/schema/SecretReferenceSite" as const;

export const admitsSecretReference = <S extends Schema.Top>(
  schema: S,
  kind: SecretReferenceSiteKind,
): S["Rebuild"] => schema.annotate({ [SchemaSecretReferenceSiteAnnotationId]: kind });

const siteKind = (value: unknown): SecretReferenceSiteKind | undefined =>
  value === "binding" || value === "lowered-command" ? value : undefined;

export const getSecretReferenceSite = (ast: AST.AST): SecretReferenceSiteKind | undefined =>
  siteKind(ast.annotations?.[SchemaSecretReferenceSiteAnnotationId]) ??
  siteKind(AST.resolve(ast)?.[SchemaSecretReferenceSiteAnnotationId]) ??
  siteKind(ast.context?.annotations?.[SchemaSecretReferenceSiteAnnotationId]);

export const isSecretReferenceSite = (ast: AST.AST): boolean => getSecretReferenceSite(ast) !== undefined;
