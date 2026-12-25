import { SchemaAST as AST, Schema } from "effect";
import { userNamedKeys } from "./user-named-keys.ts";

// ==== Values a command masked when it read them
// A masked copy was judged where its document was known, so no key in it is judged again.
const masked = new AST.Suspend(() => members);
const members = new AST.Union([
  new AST.Null(),
  new AST.Boolean(),
  new AST.Number(),
  new AST.String(),
  new AST.Arrays(false, [], [masked]),
  new AST.Objects([], [new AST.IndexSignature(Schema.String.ast, masked)], userNamedKeys),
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
