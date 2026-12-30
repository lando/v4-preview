import { SchemaAST as AST } from "effect";

/** Schema nodes can retain behavioral checks that the JSON Schema visitor cannot emit. */
export const unrepresentedFilters = (root: AST.AST): readonly string[] => {
  const filters = new Set<string>();
  const seen = new WeakSet<AST.AST>();
  const visitCheck = (check: AST.Check<unknown>, path: string): void => {
    switch (check._tag) {
      case "FilterGroup":
        for (const child of check.checks) visitCheck(child, path);
        return;
      case "Filter": {
        if (typeof check.annotations?.toJsonSchema === "function") return;
        const label =
          check.annotations?.["lando/issue-reason"] ??
          check.annotations?.message ??
          check.annotations?.expected;
        filters.add(`${path}: ${typeof label === "string" ? label : "(unlabelled)"}`);
        return;
      }
      default:
        check satisfies never;
    }
  };
  const visit = (node: AST.AST, parent: string): void => {
    if (seen.has(node)) return;
    seen.add(node);
    const path = AST.resolveIdentifier(node) ?? parent;
    for (const check of node.checks ?? []) visitCheck(check, path);
    if (node.encoding !== undefined) visit(AST.toEncoded(node), path);
    switch (node._tag) {
      case "Objects":
        for (const prop of node.propertySignatures) visit(prop.type, `${path}.${String(prop.name)}`);
        for (const index of node.indexSignatures) {
          visit(index.parameter, `${path}{key}`);
          visit(index.type, `${path}{value}`);
        }
        break;
      case "Arrays":
        for (const value of [...node.elements, ...node.rest]) visit(value, `${path}[]`);
        break;
      case "Union":
        for (const member of node.types) visit(member, path);
        break;
      case "Suspend":
        visit(node.thunk(), path);
        break;
      case "Declaration":
        for (const param of node.typeParameters) visit(param, path);
        break;
    }
  };
  visit(root, "root");
  return [...filters].sort();
};
