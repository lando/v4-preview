import { ComposedTemplateFileStep, ComposedTemplateMessageStep } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const ordinaryDeclarations = Schema.Array(
  Schema.Union([ComposedTemplateFileStep, ComposedTemplateMessageStep]),
);

export type CompiledFileMessageDeclaration =
  | (ComposedTemplateFileStep & { readonly files: { readonly directory: string } })
  | ComposedTemplateMessageStep;

/**
 * Strictly decode ordinary, composed file/message declarations and normalize
 * only their directory defaults and order. Conditions and message text stay
 * unevaluated. Manifest composition, merge assignment, rendering and path
 * checks are separate compilation/planning stages.
 */
export function compileFileMessageDeclarations(input: {
  readonly declarations: unknown;
  readonly hasDefaultFiles: boolean;
}): Result.Result<readonly CompiledFileMessageDeclaration[], Schema.SchemaError> {
  const decoded = Schema.decodeUnknownResult(ordinaryDeclarations)(input.declarations, {
    onExcessProperty: "error",
  });
  return Result.map(decoded, (declarations) => {
    const steps = declarations.map(
      (declaration): CompiledFileMessageDeclaration =>
        "files" in declaration
          ? { ...declaration, files: { directory: declaration.files.directory ?? "files" } }
          : { ...declaration },
    );
    if (input.hasDefaultFiles && !steps.some((step) => "files" in step)) {
      steps.unshift({ files: { directory: "files" } });
    }
    return steps;
  });
}
