import type { JsonSchema } from "effect";
import {
  type SchemaNode,
  conjoin,
  conjuncts,
  forbidden,
  localReference,
  schemaChild,
  schemaNode,
} from "./config-key-navigation.ts";
import type { ValidationIssuePath } from "./validation-issue.ts";

/**
 * Whether a config key's schema explicitly accepts a boolean value. This only
 * orders write candidates (`true`/`false` text versus the boolean); document
 * validation still decides which candidate is stored, so the traversal is
 * conservative: a schema that accepts anything (`{}`, `true`), a key the
 * schema cannot resolve, and any node carrying a sibling constraint this
 * traversal cannot prove boolean-safe (`not`, `if`/`then`/`else`, a `const`
 * or `enum` beside a restrictive keyword, an unresolvable `$ref`, or any
 * other keyword besides annotations, `type`, `const`, `enum`, and union
 * branches) does not count as explicitly accepting. Nested
 * `properties`/`items` never count either.
 */

const ANNOTATION_KEYWORDS = new Set([
  "$anchor",
  "$comment",
  "$defs",
  "$id",
  "$schema",
  "$vocabulary",
  "default",
  "definitions",
  "deprecated",
  "description",
  "examples",
  "readOnly",
  "title",
  "writeOnly",
]);

/** The only keywords a node may carry beside an explicit boolean acceptance. */
const EXPLICIT_KEYWORDS = new Set([...ANNOTATION_KEYWORDS, "anyOf", "const", "enum", "oneOf", "type"]);

/**
 * `conjuncts` silently drops an unresolvable `$ref`, so prove every `$ref` in
 * `$ref`/`allOf` position resolves (through `localReference`, which decodes
 * JSON Pointer escapes) before trusting the expanded conjuncts.
 */
const referencesResolve = (
  document: JsonSchema.JsonSchema,
  node: SchemaNode,
  seen: ReadonlySet<string>,
): boolean => {
  if (typeof node === "boolean") return true;
  if (typeof node.$ref === "string" && !seen.has(node.$ref)) {
    const target = localReference(document, node.$ref);
    if (target === undefined) return false;
    if (!referencesResolve(document, target, new Set([...seen, node.$ref]))) return false;
  }
  if (Array.isArray(node.allOf)) {
    for (const member of node.allOf) {
      const child = schemaNode(member);
      if (child !== undefined && !referencesResolve(document, child, seen)) return false;
    }
  }
  return true;
};

interface PartVerdict {
  /** No sibling constraint here can reject the boolean. */
  readonly compatible: boolean;
  /** This part itself names the boolean as accepted. */
  readonly explicit: boolean;
}

const INCOMPATIBLE: PartVerdict = { compatible: false, explicit: false };

/** Not proven incompatible with the boolean; used for `oneOf` sibling branches. */
const couldAcceptBoolean = (
  document: JsonSchema.JsonSchema,
  node: SchemaNode,
  value: boolean,
  seen: ReadonlySet<object>,
): boolean => {
  if (node === true) return true;
  if (node === false || seen.has(node)) return node !== false;
  if (!referencesResolve(document, node, new Set())) return true;
  const next = new Set([...seen, node]);
  return conjuncts(document, node).every((part) => {
    if (typeof part === "boolean") return part;
    if (forbidden(part)) return false;
    if ("const" in part && part.const !== value) return false;
    if (Array.isArray(part.enum) && !part.enum.includes(value)) return false;
    if (part.type !== undefined) {
      const types = typeof part.type === "string" ? [part.type] : part.type;
      if (!Array.isArray(types) || !types.includes("boolean")) return false;
    }
    if ("not" in part) {
      const negated = schemaNode(part.not);
      if (negated === true || (negated !== undefined && acceptsBoolean(document, negated, value, next)))
        return false;
    }
    for (const keyword of ["anyOf", "oneOf"] as const) {
      const branches = part[keyword];
      if (!Array.isArray(branches)) continue;
      const could = branches.some((branch) => {
        const child = schemaNode(branch);
        return child !== undefined && couldAcceptBoolean(document, child, value, next);
      });
      if (!could) return false;
    }
    return true;
  });
};

const partVerdict = (
  document: JsonSchema.JsonSchema,
  part: SchemaNode,
  value: boolean,
  seen: ReadonlySet<object>,
): PartVerdict => {
  if (typeof part === "boolean") return { compatible: part, explicit: false };
  if (Object.keys(part).some((keyword) => !EXPLICIT_KEYWORDS.has(keyword))) return INCOMPATIBLE;
  let explicit = false;
  if ("const" in part) {
    if (part.const !== value) return INCOMPATIBLE;
    explicit = true;
  }
  if ("enum" in part) {
    if (!Array.isArray(part.enum) || !part.enum.includes(value)) return INCOMPATIBLE;
    explicit = true;
  }
  if (part.type !== undefined) {
    const types = typeof part.type === "string" ? [part.type] : part.type;
    if (!Array.isArray(types) || !types.includes("boolean")) return INCOMPATIBLE;
    explicit = true;
  }
  if ("anyOf" in part) {
    if (!Array.isArray(part.anyOf) || part.anyOf.length === 0) return INCOMPATIBLE;
    const branches = part.anyOf.flatMap((branch) => {
      const child = schemaNode(branch);
      return child === undefined ? [] : [child];
    });
    if (branches.some((branch) => acceptsBoolean(document, branch, value, seen))) explicit = true;
    else if (!branches.some((branch) => couldAcceptBoolean(document, branch, value, seen)))
      return INCOMPATIBLE;
  }
  if ("oneOf" in part) {
    if (!Array.isArray(part.oneOf) || part.oneOf.length === 0) return INCOMPATIBLE;
    const branches = part.oneOf.flatMap((branch) => {
      const child = schemaNode(branch);
      return child === undefined ? [] : [child];
    });
    const accepting = branches.filter((branch) => acceptsBoolean(document, branch, value, seen));
    const could = branches.filter((branch) => couldAcceptBoolean(document, branch, value, seen));
    if (could.length === 0) return INCOMPATIBLE;
    // Exactly one branch may accept the boolean, or the `oneOf` itself rejects it.
    if (accepting.length === 1 && could.length === 1) explicit = true;
    else if (accepting.length > 0) return INCOMPATIBLE;
  }
  return { compatible: true, explicit };
};

const acceptsBoolean = (
  document: JsonSchema.JsonSchema,
  node: SchemaNode,
  value: boolean,
  seen: ReadonlySet<object>,
): boolean => {
  if (typeof node === "boolean" || seen.has(node)) return false;
  if (!referencesResolve(document, node, new Set())) return false;
  const parts = conjuncts(document, node);
  if (parts.length === 0) return false;
  const next = new Set([...seen, node]);
  const verdicts = parts.map((part) => partVerdict(document, part, value, next));
  return verdicts.every((verdict) => verdict.compatible) && verdicts.some((verdict) => verdict.explicit);
};

/**
 * Whether the document schema at `path` explicitly accepts the boolean
 * `value`. A path the schema cannot resolve, and an unconstrained extension
 * key, accept nothing here, so callers keep their fallback interpretation.
 */
export const configKeyAcceptsBoolean = (
  document: JsonSchema.JsonSchema,
  path: ValidationIssuePath,
  value: boolean,
): boolean => {
  let node: SchemaNode = conjoin(conjuncts(document, document));
  for (const segment of path) {
    const child = schemaChild(document, node, segment);
    if (child === undefined) return false;
    node = child;
  }
  return acceptsBoolean(document, node, value, new Set());
};
