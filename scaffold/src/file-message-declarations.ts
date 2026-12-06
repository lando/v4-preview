/**
 * Internal projection of already decoded and composed file/message declarations.
 * The manifest decoder and composition compiler will supply this representation;
 * it is not an authoring schema and cannot describe other step kinds. Replace
 * it with the canonical decoded template-step type when that becomes available.
 */
type DeclarationMetadata = {
  readonly id?: string;
  readonly when?: string;
  readonly group?: string;
};

type FileSetDeclaration = DeclarationMetadata & {
  readonly kind: "files";
  readonly directory?: string;
};

type MessageDeclaration = DeclarationMetadata & {
  readonly kind: "message";
  readonly text: string;
};

export type FileMessageDeclaration = FileSetDeclaration | MessageDeclaration;

export type CompiledFileMessageDeclaration =
  | (FileSetDeclaration & { readonly directory: string })
  | MessageDeclaration;

/**
 * Compile file-set directory defaults and declaration order only. Conditions
 * and message text remain authored expressions; neither is evaluated here.
 * Directory observation, merge assignment, rendering and path checks belong to
 * later compilation/planning stages, not this declaration projection.
 */
export function compileFileMessageDeclarations(input: {
  readonly declarations: readonly FileMessageDeclaration[];
  readonly hasDefaultFiles: boolean;
}): readonly CompiledFileMessageDeclaration[] {
  const steps = input.declarations.map(
    (declaration): CompiledFileMessageDeclaration =>
      declaration.kind === "files"
        ? { ...declaration, directory: declaration.directory ?? "files" }
        : { ...declaration },
  );
  if (input.hasDefaultFiles && !steps.some((step) => step.kind === "files")) {
    steps.unshift({ kind: "files", directory: "files" });
  }
  return steps;
}
