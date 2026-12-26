import { Result, Schema } from "effect";
import { LANDOFILE_EXPRESSION_SCOPES, admitExpression } from "../expressions/admission.ts";
import { analyzeExpression } from "../expressions/analysis.ts";
import type { ExpressionNode } from "../expressions/ast.ts";
import { containsReservedBinding } from "../expressions/bindings.ts";
import { expressionCauseText } from "../expressions/cause-text.ts";
import { parseExpressionEither } from "../expressions/parser.ts";
import { expressionScopeMemberPaths, expressionScopeMembers } from "../expressions/scopes.ts";
import { resolveLayerMergeRule } from "../landofile/layer-merge-rules.ts";
import { isLandofileOverride, isMergeDirective } from "../landofile/merge-directives.ts";
import { mergeValuesWithOrigins } from "../landofile/overlay-merge.ts";
import { type ValueWithOrigins, valueOriginAt, withValueOrigins } from "../landofile/overlay-origins.ts";
import { isPlainRecord } from "../landofile/record.ts";
import { VARIANT_EXCLUDED_FIELDS } from "../landofile/variant-path.ts";
import { SNAPSHOT_RENDER_BUDGET, collectSnapshotTemplateViolations } from "../recipes/snapshot-template.ts";
import { LandofileShape } from "./landofile.ts";
import { LandofileAuthoringFragmentWire } from "./landofile-authoring.ts";
import { decodeLandofileSourceValue, encodeLandofileSourceValue } from "./landofile-directive-codec.ts";
import { LandofileSourceValue } from "./landofile-source.ts";
import { optionValueMatchesDescriptor } from "./recipe-option.ts";
import type { RecipeConfigLayer, RecipeSource } from "./recipe-source.ts";
import {
  type RecipeCompileIssue,
  type RecipeCompileIssues,
  collectedIssues,
  recipeIssue,
  recipeOptionSuggestion,
  recipeSchemaIssues,
} from "./recipe-source-error.ts";
import {
  lowerSourceConfig,
  validateReadIncludePayloads,
  validateSourceConfig,
} from "./recipe-source-literals.ts";
import { parseValidationIssuePath } from "./validation-issue.ts";

// A condition reads only recipe options, but names any Landofile scope so a misplaced read says so.
const CONDITION_SCOPES: ReadonlyArray<string> = [...LANDOFILE_EXPRESSION_SCOPES, "options"];

const nonBooleanOperand = (node: ExpressionNode, source: RecipeSource, scope: string): string | undefined => {
  if (node.kind === "Path" && node.segments.length === 1) {
    const [name] = expressionScopeMembers(node, scope).members;
    const type = name === undefined ? undefined : source.options?.[name]?.type;
    if (
      !type ||
      type.kind === "secret" ||
      optionValueMatchesDescriptor(type, true) ||
      optionValueMatchesDescriptor(type, false)
    )
      return undefined;
    return `${scope}.${name}`;
  }
  if (node.kind === "Conditional")
    return (
      nonBooleanOperand(node.consequent, source, scope) ?? nonBooleanOperand(node.alternate, source, scope)
    );
  // These return one of their operands unchanged.
  if (node.kind === "Call" && ["and", "or", "default"].includes(node.callee)) {
    for (const arg of node.args) {
      const invalid = nonBooleanOperand(arg, source, scope);
      if (invalid !== undefined) return invalid;
    }
    return undefined;
  }
  const { kind } = analyzeExpression(node);
  if (kind === "unknown" || kind === "boolean") return undefined;
  return node.kind === "Call" ? `${node.callee}(...)` : `${kind} literal`;
};

export const conditionIssue = (
  source: RecipeSource,
  when: string,
  path: readonly (string | number)[],
  scope: "recipe" | "options",
  priorOptions?: ReadonlySet<string>,
): RecipeCompileIssue | undefined => {
  const fail = (message: string, suggestion?: string) =>
    recipeIssue("condition-invalid", path, message, suggestion);
  const parsed = parseExpressionEither(when.includes("{{") ? when : `{{ ${when} }}`, {
    filePath: `recipe:${source.id}`,
  });
  if (Result.isFailure(parsed)) return fail(parsed.failure.message);
  if (scope === "recipe" && analyzeExpression(parsed.success).scopes.has("options"))
    return fail(
      "A variant condition must use recipe.<option>, not options.<option>.",
      'Write when: "{{ recipe.<option> }}".',
    );
  if (scope === "recipe" && !when.includes("{{"))
    return fail("A variant condition must be enclosed in {{ and }}.", 'Write when: "{{ recipe.<option> }}".');
  const admission = admitExpression(parsed.success, {
    knownScopes: CONDITION_SCOPES,
    admittedScopes: [scope],
    helpers: "pure",
    shellParameters: "reject",
    secretReferences: "reject",
  });
  const [segment, ...rest] = parsed.success.segments;
  const single = segment?.kind === "InterpolationSegment" && rest.length === 0 ? segment : undefined;
  // A condition is one whole expression; text built around one is the composite cause.
  if (admission._tag === "Rejected" || single === undefined) {
    const { message, suggestion } = expressionCauseText(
      admission._tag === "Rejected" ? admission.causes[0] : { _tag: "Composite" },
      { knownScopes: CONDITION_SCOPES },
    );
    return fail(message, suggestion);
  }
  const members = expressionScopeMembers(single.expression, scope);
  if (!members.analyzable) return fail("Condition must select options by static name.");
  const required = expressionScopeMemberPaths(single.expression, scope, "member", "required").paths;
  for (const name of members.members) {
    const option = source.options?.[name];
    if (!Object.hasOwn(source.options ?? {}, name) || option?.type === undefined)
      return fail(`Condition reads undeclared option '${name}'.`, recipeOptionSuggestion(source, name));
    if (option.type.kind === "secret") return fail(`Condition reads secret option '${name}'.`);
    if (priorOptions !== undefined && !priorOptions.has(name))
      return fail(
        `Constraint condition must reference only earlier options, not '${name}'.`,
        "Declare the referenced option before the constrained option.",
      );
    if (
      option.type.kind === "optional" &&
      option.default === undefined &&
      required.some(([key]) => key === name)
    )
      return fail(
        `Condition reads optional option '${name}' without a default.`,
        `Declare a default or use default(${scope}.${name}, false).`,
      );
  }
  const invalid = nonBooleanOperand(single.expression, source, scope);
  if (invalid !== undefined)
    return fail(
      `Condition operand '${invalid}' cannot resolve to a boolean.`,
      "Compare the option with a value using eq(...).",
    );
  if (scope === "recipe") return undefined;
  const reason = collectSnapshotTemplateViolations(single.expression)[0]?.reason;
  switch (reason) {
    case undefined:
      return undefined;
    case "depth-exceeded":
      return fail(
        `Condition exceeds the snapshot expression depth limit of ${SNAPSHOT_RENDER_BUDGET.maxDepth}.`,
      );
    case "helper-forbidden":
      return fail("Condition calls a helper not supported by snapshot templates.");
    case "template-scope":
      return fail("Condition reads a scope not supported by snapshot templates.");
    default:
      return reason satisfies never;
  }
};

export const constraintMessageIssue = (
  source: RecipeSource,
  message: string,
  path: readonly (string | number)[],
  priorOptions: ReadonlySet<string>,
): RecipeCompileIssue | undefined => {
  if (!message.includes("{{")) return undefined;
  const fail = (detail: string, suggestion?: string) =>
    recipeIssue("condition-invalid", path, detail, suggestion);
  const parsed = parseExpressionEither(message, { filePath: `recipe:${source.id}` });
  if (Result.isFailure(parsed)) return fail(parsed.failure.message);
  const admission = admitExpression(parsed.success, {
    knownScopes: CONDITION_SCOPES,
    admittedScopes: ["options"],
    helpers: "pure",
    shellParameters: "reject",
    secretReferences: "reject",
  });
  if (admission._tag === "Rejected") {
    const { message: detail, suggestion } = expressionCauseText(admission.causes[0], {
      knownScopes: CONDITION_SCOPES,
    });
    return fail(detail, suggestion);
  }
  for (const segment of parsed.success.segments) {
    if (segment.kind !== "InterpolationSegment") continue;
    const members = expressionScopeMembers(segment.expression, "options");
    if (!members.analyzable) return fail("Constraint message must select options by static name.");
    const required = expressionScopeMemberPaths(segment.expression, "options", "member", "required").paths;
    for (const name of members.members) {
      const option = source.options?.[name];
      if (!Object.hasOwn(source.options ?? {}, name) || option?.type === undefined)
        return fail(
          `Constraint message reads undeclared option '${name}'.`,
          recipeOptionSuggestion(source, name),
        );
      if (option.type.kind === "secret") return fail(`Constraint message reads secret option '${name}'.`);
      if (!priorOptions.has(name))
        return fail(
          `Constraint message must reference only earlier options, not '${name}'.`,
          "Declare the referenced option before the constrained option.",
        );
      if (
        option.type.kind === "optional" &&
        option.default === undefined &&
        required.some(([key]) => key === name)
      )
        return fail(
          `Constraint message reads optional option '${name}' without a default.`,
          `Declare a default or use default(options.${name}, "").`,
        );
    }
    const reason = collectSnapshotTemplateViolations(segment.expression)[0]?.reason;
    switch (reason) {
      case undefined:
        break;
      case "depth-exceeded":
        return fail(
          `Constraint message exceeds the snapshot expression depth limit of ${SNAPSHOT_RENDER_BUDGET.maxDepth}.`,
        );
      case "helper-forbidden":
        return fail("Constraint message calls a helper not supported by snapshot templates.");
      case "template-scope":
        return fail("Constraint message reads a scope not supported by snapshot templates.");
      default:
        return reason satisfies never;
    }
  }
  return undefined;
};

type Path = readonly (string | number)[];

// Validate expressions on a materialized copy, but retain directives for ordered merging.
const prepareLayer = (
  source: RecipeSource,
  config: unknown,
  configPath: Path,
  issues: RecipeCompileIssue[],
): Mapping | undefined => {
  if (containsReservedBinding(config))
    issues.push(recipeIssue("config-invalid", configPath, "Configuration contains a reserved binding."));
  const authored = (path: Path) => [...configPath, ...path];
  const checked = Schema.decodeUnknownResult(LandofileAuthoringFragmentWire)(config, {
    onExcessProperty: "error",
    errors: "all",
  });
  if (Result.isFailure(checked)) {
    issues.push(
      ...recipeSchemaIssues(
        "config-invalid",
        checked.failure.issue,
        config,
        authored,
        "Recipe configuration is invalid.",
      ),
    );
    return;
  }
  const native = decodeLandofileSourceValue(config);
  if (!isPlainRecord(native) || isMergeDirective(native)) {
    issues.push(recipeIssue("config-invalid", configPath, "Recipe configuration must be a mapping."));
    return;
  }
  const materialized = mergeValuesWithOrigins(
    LandofileShape,
    withValueOrigins({}, () => configPath),
    withValueOrigins(native, authored),
  );
  const origin = (path: Path) => valueOriginAt(materialized.origins, path).source;
  if (Schema.is(LandofileSourceValue)(materialized.value))
    issues.push(...validateSourceConfig(source, materialized.value, origin));
  else issues.push(recipeIssue("config-invalid", configPath, "Materialized configuration is invalid."));
  return native;
};

type Mapping = Record<string, unknown>;
type Entry = { readonly when?: string; readonly config: Mapping };

// Only disjoint plain-map members commute. Fold those (including every root-only key)
// through all earlier entries; leave collisions in place. A keyed collection (even map
// form depends_on), whole-entry map, list, scalar or directive is one indivisible operation. Tooling
// inputs are ordered: moving a new argument ahead of an earlier one changes its position.
const split = (config: Mapping, earlier: readonly Mapping[], path: Path = []): [Mapping, Mapping] => {
  const fold: Mapping = Object.create(null);
  const retain: Mapping = Object.create(null);
  for (const [key, value] of Object.entries(config)) {
    const prior = earlier.filter((entry) => Object.hasOwn(entry, key)).map((entry) => entry[key]);
    const at = [...path, key];
    const rule = resolveLayerMergeRule(LandofileShape, at);
    if (!prior.length) fold[key] = value;
    else if (
      isPlainRecord(value) &&
      !isMergeDirective(value) &&
      prior.every(isPlainRecord) &&
      !prior.some(isMergeDirective) &&
      !(path.length === 2 && path[0] === "tooling" && (key === "args" || key === "flags")) &&
      rule.descriptor.kind !== "keyed" &&
      !rule.replacesRecord
    ) {
      const [up, rest] = split(value, prior, at);
      if (Object.keys(up).length || !Object.keys(rest).length) fold[key] = up;
      if (Object.keys(rest).length) retain[key] = rest;
    } else retain[key] = value;
  }
  return [fold, retain];
};

const includeIdentity = (entry: unknown): string => {
  const { source, path, kind, namespace } = isPlainRecord(entry) ? entry : { source: entry };
  return JSON.stringify(kind === "tooling" ? ["tooling", namespace ?? source] : [source, path]);
};

/**
 * Each Landofile layer resolves its own `includes`, but recipes compile into one file, so a child's list
 * must carry its parent's entries. A child entry for the same source, or tooling namespace, replaces the
 * parent's; `!override` replaces them all.
 */
const withInheritedIncludes = (
  parent: ValueWithOrigins<Path>,
  child: ValueWithOrigins<Path>,
): ValueWithOrigins<Path> => {
  if (!isPlainRecord(parent.value) || !isPlainRecord(child.value)) return child;
  const { includes: inherited } = parent.value;
  const { includes: declared } = child.value;
  if (!Array.isArray(inherited) || !Array.isArray(declared)) return child;
  const replaced = new Set(declared.map(includeIdentity));
  const at = (origins: ValueWithOrigins<Path>["origins"], index: number) =>
    valueOriginAt(origins, ["includes", index]);
  const entries = [
    ...inherited.flatMap((value, index) =>
      replaced.has(includeIdentity(value)) ? [] : [{ value, origins: at(parent.origins, index) }],
    ),
    ...declared.map((value, index) => ({ value, origins: at(child.origins, index) })),
  ];
  const children = new Map(child.origins.children).set("includes", {
    ...valueOriginAt(child.origins, ["includes"]),
    children: new Map(entries.map(({ origins }, index) => [index, origins])),
  });
  return {
    value: { ...child.value, includes: entries.map(({ value }) => value) },
    origins: { ...child.origins, children },
  };
};

/** Compiler and candidate lint share the exact generated coordinates, including split child bases. */
export const generatedRecipeConfig = (
  source: RecipeSource,
  layers: readonly RecipeConfigLayer[],
  supplied = true,
): Result.Result<ValueWithOrigins<Path>, RecipeCompileIssues> => {
  const issues: RecipeCompileIssue[] = [];
  let root = withValueOrigins({}, (): Path => []);
  const variants: Entry[] = [];
  const prefixes: Path[] = [];
  for (const [index, layer] of layers.entries()) {
    const prefix: Path = supplied ? ["configLayers", index] : index === 0 ? [] : ["variants", index - 1];
    const at = [...prefix, "config"];
    const excluded = layer.when === undefined ? (["variants"] as const) : VARIANT_EXCLUDED_FIELDS;
    for (const key of excluded) {
      if (!Object.hasOwn(layer.config, key)) continue;
      issues.push(
        recipeIssue(
          "config-invalid",
          [...at, key],
          layer.when === undefined
            ? "Recipe config cannot declare variants."
            : `A variant cannot declare ${key}.`,
          key === "variants"
            ? "Add a separate entry to the recipe's variants list."
            : key === "includes"
              ? 'Declare the include in base config with when: "{{ recipe.<option> }}" on the entry.'
              : `Declare ${key} in base config; it cannot be conditional.`,
        ),
      );
    }
    let config = prepareLayer(source, layer.config, at, issues);
    if (layer.when !== undefined) {
      const issue = conditionIssue(source, layer.when, [...prefix, "when"], "recipe");
      if (issue) issues.push(issue);
    }
    if (!config) continue;
    if (layer.when === undefined) {
      const [base, rest] = split(
        config,
        variants.map((entry) => entry.config),
      );
      root = mergeValuesWithOrigins(
        LandofileShape,
        root,
        withInheritedIncludes(
          root,
          withValueOrigins(base, (path) => [...at, ...path]),
        ),
      );
      if (!Object.keys(rest).length) continue;
      config = rest;
    }
    variants.push(layer.when === undefined ? { config } : { when: layer.when, config });
    prefixes.push(prefix);
  }
  const services = isPlainRecord(root.value) ? root.value.services : undefined;
  for (const [name, option] of Object.entries(source.options ?? {})) {
    if (!("disposition" in option) || !option.disposition) continue;
    const [key, service] = parseValidationIssuePath(option.disposition.field) ?? [];
    if (
      key === "services" &&
      typeof service === "string" &&
      !(isPlainRecord(services) && Object.hasOwn(services, service)) &&
      variants.some(({ config }) => {
        const map = isLandofileOverride(config.services) ? config.services.value : config.services;
        return isPlainRecord(map) && Object.hasOwn(map, service);
      })
    )
      issues.push(
        recipeIssue(
          "secret-invalid",
          ["options", name, "disposition", "field"],
          `Secret binding targets service '${service}' defined only by a variant.`,
          "Declare the service in base config.",
        ),
      );
  }
  const failed = collectedIssues(issues);
  if (failed) return Result.fail(failed);
  if (!variants.length) return Result.succeed(root);
  const origins = withValueOrigins(
    variants,
    ([index, ...path]): Path => (typeof index === "number" ? [...(prefixes[index] ?? []), ...path] : []),
  ).origins;
  return Result.succeed({
    value: { ...(isPlainRecord(root.value) ? root.value : {}), variants },
    origins: { ...root.origins, children: new Map(root.origins.children).set("variants", origins) },
  });
};

export const compileSourceLayers = (
  source: RecipeSource,
  layers: readonly RecipeConfigLayer[],
  supplied: boolean,
): Result.Result<ExpressionNode, RecipeCompileIssues> => {
  const generated = generatedRecipeConfig(source, layers, supplied);
  if (Result.isFailure(generated)) return Result.fail(generated.failure);
  const origin = (path: Path) => valueOriginAt(generated.success.origins, path).source;
  const wire = encodeLandofileSourceValue(generated.success.value);
  const json = Schema.decodeUnknownResult(LandofileSourceValue)(wire, { errors: "all" });
  if (Result.isFailure(json))
    return Result.fail(
      recipeSchemaIssues(
        "config-invalid",
        json.failure.issue,
        wire,
        origin,
        "Composed configuration is not a valid source value.",
      ),
    );
  const reads = collectedIssues(validateReadIncludePayloads(source, json.success, origin));
  if (reads) return Result.fail(reads);
  return Result.mapError(lowerSourceConfig(json.success), (issue): RecipeCompileIssues => [issue]);
};
