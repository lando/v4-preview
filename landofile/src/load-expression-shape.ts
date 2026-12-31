import type { ExpressionNode, ExpressionTemplate } from "@lando/sdk/expressions";
import { classifyAssignmentEntry, landofilePolicyPath, resolveLayerMergeRule } from "@lando/sdk/landofile";
import { LandofileShape, type ParsedPendingSite } from "@lando/sdk/schema";
import { Predicate } from "effect";
import type { EnvironmentRecorder } from "./environment-dependencies.ts";
import type { LandofileLoadPolicy, LandofileLoadSource } from "./load-expression-file.ts";
import type { LoadFailureRecorder } from "./load-failures.ts";

export interface ResolveLandofileLoadExpressionsOptions {
  readonly defaultServiceType?: string;
  /** Decode the built-in whole-file renderer's literal key escapes during the value pass. */
  readonly wholeFileLando?: boolean;
  readonly pathPrefix?: readonly (string | number)[];
  readonly document?: unknown;
  readonly recorder?: LoadFailureRecorder | undefined;
  /** Composition validates unkeyable assignment entries only if they survive. */
  readonly deferUnkeyableAssignmentExpressions?: boolean | undefined;
  /** Records static env members for every parsed expression site (deferred included). */
  readonly environmentRecorder?: EnvironmentRecorder | undefined;
  readonly value: unknown;
  readonly source: LandofileLoadSource;
  readonly policy: LandofileLoadPolicy;
  readonly pendingSites?: ParsedPendingSite[] | undefined;
}

const assignmentRuleAt = (authored: readonly (string | number)[]) => {
  const path = landofilePolicyPath(authored);
  const { descriptor } = resolveLayerMergeRule(LandofileShape, path.slice(0, -1));
  return descriptor.kind === "assignments" ? descriptor : undefined;
};

export const assignmentAt = (value: unknown, authored: readonly (string | number)[]) => {
  if (typeof authored.at(-1) !== "number") return undefined;
  const rule = assignmentRuleAt(authored);
  if (rule !== undefined) return { syntax: rule.syntax, entry: classifyAssignmentEntry(value, rule.syntax) };
};

export const invalidAssignmentMapNameAt = (authored: readonly (string | number)[]) => {
  const name = authored.at(-1);
  if (typeof name !== "string" || (name !== "" && name !== "__proto__" && !name.includes("="))) return false;
  const rule = assignmentRuleAt(authored);
  return rule !== undefined && classifyAssignmentEntry(name, rule.syntax, "map-key").kind === "invalid";
};

export const acceptsImport = (path: readonly (string | number)[]): boolean => {
  const site = landofilePolicyPath(path);
  return (
    site.length === 6 &&
    site[0] === "services" &&
    site[2] === "tls" &&
    site[3] === "ca" &&
    site[4] === "certs" &&
    typeof site[5] === "number"
  );
};

export const invalidImportRefPath = (
  value: unknown,
  path: readonly (string | number)[],
): readonly (string | number)[] | undefined => {
  if (!Predicate.isObjectOrArray(value)) return undefined;
  if ("_tag" in value && value._tag === "ImportRef") {
    return acceptsImport(path) ? undefined : path;
  }
  for (const [key, entry] of Object.entries(value)) {
    const nested = invalidImportRefPath(entry, [...path, Array.isArray(value) ? Number(key) : key]);
    if (nested !== undefined) return nested;
  }
  return undefined;
};

export const callDepth = (node: ExpressionNode): number => {
  switch (node.kind) {
    case "Literal":
    case "Path":
      return 0;
    case "ArrayLiteral":
      return Math.max(0, ...node.elements.map(callDepth));
    case "ObjectLiteral":
      return Math.max(0, ...node.entries.map((entry) => callDepth(entry.value)));
    case "Access":
      return callDepth(node.target);
    case "Conditional":
      return Math.max(callDepth(node.test), callDepth(node.consequent), callDepth(node.alternate));
    case "Call":
      return (
        Math.max(0, ...node.args.map(callDepth)) +
        (node.callee === "load" || node.callee === "import" ? 1 : 0)
      );
    default:
      return node satisfies never;
  }
};

export const containsLoad = (node: ExpressionNode): boolean => {
  switch (node.kind) {
    case "Literal":
    case "Path":
      return false;
    case "ArrayLiteral":
      return node.elements.some(containsLoad);
    case "ObjectLiteral":
      return node.entries.some((entry) => containsLoad(entry.value));
    case "Access":
      return containsLoad(node.target);
    case "Conditional":
      return containsLoad(node.test) || containsLoad(node.consequent) || containsLoad(node.alternate);
    case "Call":
      return node.callee === "load" || node.callee === "import" || node.args.some(containsLoad);
    default:
      return node satisfies never;
  }
};

export const containsContextPath = (node: ExpressionNode): boolean => {
  switch (node.kind) {
    case "Literal":
      return false;
    case "Path":
      return true;
    case "ArrayLiteral":
      return node.elements.some(containsContextPath);
    case "ObjectLiteral":
      return node.entries.some((entry) => containsContextPath(entry.value));
    case "Access":
      return (
        containsContextPath(node.target) ||
        node.segments.some((segment) => segment.type === "dynamic" && containsContextPath(segment.expr))
      );
    case "Conditional":
      return (
        containsContextPath(node.test) ||
        containsContextPath(node.consequent) ||
        containsContextPath(node.alternate)
      );
    case "Call":
      return node.args.some(containsContextPath);
    default:
      return node satisfies never;
  }
};

export const templateExpression = (template: ExpressionTemplate): ExpressionNode | undefined => {
  if (!template.whole) return undefined;
  const segment = template.segments[0];
  return segment?.kind === "InterpolationSegment" ? segment.expression : undefined;
};
