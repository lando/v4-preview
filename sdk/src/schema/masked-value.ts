import { SchemaAST as AST, Schema } from "effect";
import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { SchemaDeclarationInputAnnotationId } from "./map-input.ts";

const readable = { [SchemaNotCredentialAnnotationId]: true };
const masked = new AST.Suspend(() => members);
const members = new AST.Union([
  new AST.Null(),
  new AST.Boolean(readable),
  new AST.Number(readable),
  new AST.String(readable),
  new AST.Arrays(false, [], [masked], readable),
  new AST.Objects([], [new AST.IndexSignature(Schema.String.ast, masked)], readable),
]);

/**
 * Annotates a value whose secret-named fields were masked when it was read. Only the read knows where in its
 * document the value stood, so the output boundary applies the ordinary string rules and does not judge the names
 * again.
 */
export const maskedWhenRead = { [SchemaDeclarationInputAnnotationId]: masked };
