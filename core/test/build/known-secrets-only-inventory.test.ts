import { expect, test } from "bun:test";
import { SchemaKnownSecretsOnlyAnnotationId } from "@lando/sdk/schema";
import { SchemaAST as AST } from "effect";
import { loadAllBuiltInCommandSpecs } from "../../src/cli/built-in-command-registry.ts";

test("only the app:open target URL may skip pattern redaction in built-in results", async () => {
  const marked = new Set<string>();
  const ancestors = new Set<AST.AST>();
  const visit = (ast: AST.AST, path: string): void => {
    if (ancestors.has(ast)) return;
    ancestors.add(ast);
    if (
      [ast.annotations, AST.resolve(ast), ast.context?.annotations].some(
        (annotations) => annotations?.[SchemaKnownSecretsOnlyAnnotationId] === true,
      )
    )
      marked.add(path);
    for (const link of ast.encoding ?? []) visit(link.to, path);
    if (AST.isObjects(ast)) {
      for (const { name, type } of ast.propertySignatures) visit(type, `${path}.${String(name)}`);
      for (const { type } of ast.indexSignatures) visit(type, `${path}.*`);
    } else if (AST.isArrays(ast)) {
      for (const element of [...ast.elements, ...ast.rest]) visit(element, `${path}[]`);
    } else if (AST.isUnion(ast)) {
      for (const member of ast.types) visit(member, path);
    } else if (AST.isSuspend(ast)) {
      visit(ast.thunk(), path);
    } else if (AST.isDeclaration(ast)) {
      for (const type of ast.typeParameters) visit(type, path);
    }
    ancestors.delete(ast);
  };

  for (const { spec } of await loadAllBuiltInCommandSpecs()) visit(spec.resultSchema.ast, spec.id);
  expect([...marked]).toEqual(["app:open.targets[].url"]);
});
