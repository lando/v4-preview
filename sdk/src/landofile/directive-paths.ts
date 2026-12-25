import { SchemaAST as AST, Schema } from "effect";
import { LandofileShape } from "../schema/landofile.ts";
import { resolveLayerMergeRule } from "./layer-merge-rules.ts";
import { isLandofileOverride } from "./merge-directives.ts";
import { isPlainRecord } from "./record.ts";
import { landofilePolicyPath, variantConfigAt } from "./variant-path.ts";

export type DirectivePath = ReadonlyArray<string | number>;

export const childAsts = (node: AST.AST, key: string | number): ReadonlyArray<AST.AST> => {
  const ast = AST.toEncoded(node);
  switch (ast._tag) {
    case "Unknown":
    case "Any":
      return [ast];
    case "Union":
      return ast.types.flatMap((member) => childAsts(member, key));
    case "Suspend":
      return childAsts(ast.thunk(), key);
    case "Declaration":
      return ast.typeParameters.flatMap((parameter) => childAsts(parameter, key));
    case "Arrays":
      return typeof key === "number"
        ? [ast.elements[key] ?? ast.rest[0]].filter((value) => value !== undefined)
        : [];
    case "Objects":
      return [
        ...ast.propertySignatures
          .filter((property) => property.name === key)
          .map((property) => property.type),
        ...ast.indexSignatures
          .filter((index) => Schema.is(Schema.make(index.parameter))(key))
          .map((index) => index.type),
      ];
    default:
      return [];
  }
};

/** Whether a path addresses a member of the canonical authored schema. */
export const isAuthoredKey = (path: DirectivePath): boolean => {
  let nodes: ReadonlyArray<AST.AST> = [LandofileShape.ast];
  for (const segment of path) nodes = nodes.flatMap((node) => childAsts(node, segment));
  return nodes.length > 0;
};

/** Explain an unsupported directive placement, or return undefined for a stable member path. */
export const directivePathProblem = (input: unknown, authored: DirectivePath): string | undefined => {
  const path = landofilePolicyPath(authored);
  if (path.length === 0) return "Directives require a mapping member inside config.";
  if (!isAuthoredKey(path)) return "Unknown authored target key.";
  let current =
    path !== authored && typeof authored[1] === "number" ? variantConfigAt(input, authored[1]) : input;
  for (let index = 0; index < path.length; index += 1) {
    const segment = path[index];
    if (segment === undefined) return "Missing directive path.";
    const prefix = path.slice(0, index);
    if (typeof segment === "number") {
      const rule = resolveLayerMergeRule(LandofileShape, prefix).descriptor;
      const entry: unknown = Array.isArray(current) ? current[segment] : undefined;
      const toolingVars =
        prefix.length === 1 &&
        prefix[0] === "includes" &&
        isPlainRecord(entry) &&
        entry.kind === "tooling" &&
        path[index + 1] === "vars";
      if (!Array.isArray(current) || (rule.kind !== "keyed" && !toolingVars))
        return "Directive crosses a non-index-preserving decode branch.";
      current = current[segment];
    } else {
      if (!isPlainRecord(current)) return "Directive crosses a reshaped value.";
      if (index > 0 && typeof path[index - 1] === "number") {
        const rule = resolveLayerMergeRule(LandofileShape, path.slice(0, index - 1)).descriptor;
        if (rule.kind === "keyed") {
          const identityFields: Readonly<Record<typeof rule.identity, readonly string[]>> = {
            "route-match": ["hostname", "scheme", "pathPrefix"],
            "dependency-service": ["service"],
            "extension-name": [],
            "filter-name-or-kind": ["name", "kind"],
            "endpoint-name": ["name"],
            "port-name": ["name"],
            "log-id": ["id", "path"],
            "schedule-name": ["name"],
          };
          if (identityFields[rule.identity].includes(segment))
            return "Cannot change a keyed-list identity field; override the containing collection.";
        }
      }
      if (prefix.at(-1) === "depends_on" && !Array.isArray(current))
        return "Directive crosses the dependency-map decode boundary.";
      if (
        prefix.at(-1) === "security" &&
        ["cas", "certificate-authority", "certificate-authorities"].includes(segment)
      )
        return "Directives on security CA aliases are unsupported; override security using canonical ca.";
      current = current[segment];
      if (isLandofileOverride(current)) current = current.value;
    }
  }
  return undefined;
};
