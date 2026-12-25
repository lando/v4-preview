import { SchemaAST as AST, Schema } from "effect";
import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";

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

export const SchemaSelectedValueAnnotationId = "lando/schema/SelectedValue" as const;
export const SchemaMaskedSelectionsAnnotationId = "lando/schema/MaskedSelections" as const;

/**
 * Annotates a value a command selected from a document. Only the read knows where in the document it stood, so
 * masking it there is exact, while a result alone can only have its names judged. It changes nothing unless the
 * result schema around it carries {@link maskedSelections}.
 */
export const selectedValue = { [SchemaSelectedValueAnnotationId]: masked };

/**
 * Annotates a result schema whose {@link selectedValue}s were masked when they were read, so output applies the
 * ordinary string rules to them and does not judge the names again. Only the code that masks the reads may apply it.
 */
export const maskedSelections = { [SchemaMaskedSelectionsAnnotationId]: true };
