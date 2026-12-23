import { Result, Schema } from "effect";
import { RecipeSnapshotError } from "../errors/recipe.ts";
import type { ExpressionNode } from "../expressions/ast.ts";
import { containsReservedBinding } from "../expressions/bindings.ts";
import { evaluateExpressionEither, evaluateTemplateEither } from "../expressions/evaluator.ts";
import { parseLandofileValueEither } from "../expressions/parser.ts";
import { includeEntryPath } from "../landofile/execution-site-paths.ts";
import {
  type CompilationContext,
  ComposedCompiledLandofile,
  type ParsedPendingSite,
} from "../schema/compiled-landofile.ts";
import { LandofileSourceValue } from "../schema/landofile-source.ts";
import type { RecipeOptionValue } from "../schema/recipe-identity.ts";
import type { RecipeSnapshot } from "../schema/recipe-snapshot.ts";
import type { ValidationIssuePath } from "../schema/validation-issue.ts";
import { recipeConfigValue, recipeOptionReadRefusal, unreadIncludePayload } from "./config-value.ts";
import { SNAPSHOT_RENDER_BUDGET, prepareRecipeSnapshot } from "./snapshot-render.ts";
import { snapshotStaticValue } from "./snapshot-source.ts";

type LiteralCompilation = { readonly value: unknown; readonly sites: readonly ParsedPendingSite[] };

type RenderSnapshot = (
  options: Record<string, RecipeOptionValue>,
  context: CompilationContext,
) => Result.Result<ComposedCompiledLandofile, RecipeSnapshotError>;

/** With no options, prepare a renderer for repeated evaluations of the same snapshot. */
export function renderCompiledRecipeSnapshot(snapshot: RecipeSnapshot): RenderSnapshot;
export function renderCompiledRecipeSnapshot(
  snapshot: RecipeSnapshot,
  options: Record<string, RecipeOptionValue>,
  context: CompilationContext,
): ReturnType<RenderSnapshot>;
export function renderCompiledRecipeSnapshot(
  snapshot: RecipeSnapshot,
  ...args: [] | Parameters<RenderSnapshot>
) {
  const render = makeSnapshotRenderer(snapshot);
  return args.length === 0 ? render : render(...args);
}

const makeSnapshotRenderer = (snapshot: RecipeSnapshot): RenderSnapshot => {
  const recipeId = snapshot.identity.recipeId;
  const plain = prepareRecipeSnapshot(snapshot);
  const fail = (
    path: ValidationIssuePath,
    message: string,
    remediation = "Correct the authored snapshot literal or use plain option/helper data.",
  ) =>
    new RecipeSnapshotError({
      recipeId,
      reason: "render-output-invalid",
      path: path.join("."),
      message,
      remediation,
    });
  const refuse = (
    path: ValidationIssuePath,
    refusal: { readonly message: string; readonly suggestion?: string },
  ) =>
    new RecipeSnapshotError({
      recipeId,
      reason: "authored-value-refused",
      path: path.join("."),
      message: refusal.message,
      remediation: refusal.suggestion ?? "Correct the authored snapshot literal.",
    });
  const compileAuthoredLiterals = () => {
    const source = plain.source();
    if (Result.isFailure(source)) return Result.fail(fail(["template", "expression"], source.failure));
    const literals = new Map<ExpressionNode, LiteralCompilation>();
    const sourcePaths = new Map<ExpressionNode, ValidationIssuePath>();
    const authored = snapshotStaticValue(source.success);
    const filePath = `recipe:${recipeId}`;
    const compile = (
      node: ExpressionNode,
      path: ValidationIssuePath,
      sourcePath: ValidationIssuePath,
      unreadPayload = false,
    ): Result.Result<void, RecipeSnapshotError> => {
      sourcePaths.set(node, sourcePath);
      switch (node.kind) {
        case "Literal": {
          if (typeof node.value !== "string") return Result.succeed(undefined);
          const decision = recipeConfigValue(node.value, path, {
            id: recipeId,
            document: authored,
            unreadPayload,
          });
          switch (decision._tag) {
            case "Literal":
              return Result.succeed(undefined);
            case "Refused":
              return Result.fail(refuse(sourcePath, decision.refusal));
            case "Admitted":
              break;
            default:
              return decision satisfies never;
          }
          const options = recipeOptionReadRefusal(decision.template, snapshot.optionTypes);
          if (options !== undefined) return Result.fail(refuse(sourcePath, options));
          // A list entry's KEY= part is literal text; only its value part is an expression site. The
          // output keeps the whole entry as one template, which the serializer writes back with the
          // same escapes the author used.
          const entry =
            decision.text === node.value
              ? Result.succeed(decision.template)
              : parseLandofileValueEither(node.value, { filePath });
          if (Result.isFailure(entry)) return Result.fail(fail(sourcePath, entry.failure.message));
          const active = entry.success.segments.some(
            (segment) => segment.kind === "InterpolationSegment" || segment.kind === "SecretRefSegment",
          );
          if (!active) {
            const evaluated = evaluateTemplateEither(entry.success, {});
            if (Result.isFailure(evaluated)) return Result.fail(fail(sourcePath, evaluated.failure.message));
            literals.set(node, { value: evaluated.success, sites: [] });
          } else {
            const source = { file: filePath, layer: "canonical" as const, path: sourcePath };
            literals.set(node, {
              value: node.value,
              sites: [{ id: JSON.stringify(source), source, path, template: entry.success }],
            });
          }
          return Result.succeed(undefined);
        }
        case "ObjectLiteral": {
          const unread =
            unreadPayload ||
            (includeEntryPath(path) && unreadIncludePayload(path, snapshotStaticValue(node)));
          for (const [index, entry] of node.entries.entries()) {
            const result = compile(
              entry.value,
              [...path, entry.key],
              [...sourcePath, "entries", index, "value"],
              unread && !(includeEntryPath(path) && entry.key === "when"),
            );
            if (Result.isFailure(result)) return result;
          }
          return Result.succeed(undefined);
        }
        case "ArrayLiteral":
          for (const [index, entry] of node.elements.entries()) {
            const result = compile(
              entry,
              [...path, index],
              [...sourcePath, "elements", index],
              unreadPayload,
            );
            if (Result.isFailure(result)) return result;
          }
          return Result.succeed(undefined);
        case "Conditional":
          for (const [key, child] of [
            ["consequent", node.consequent],
            ["alternate", node.alternate],
          ] as const) {
            const result = compile(child, path, [...sourcePath, key], unreadPayload);
            if (Result.isFailure(result)) return result;
          }
          return Result.succeed(undefined);
        case "Call":
        case "Access":
        case "Path":
          return Result.succeed(undefined);
        default:
          return node satisfies never;
      }
    };
    const compiled = compile(source.success, [], ["template", "expression"]);
    if (Result.isFailure(compiled)) return Result.fail(compiled.failure);
    return Result.succeed({ root: source.success, literals, sourcePaths });
  };
  let authoredCompilation: ReturnType<typeof compileAuthoredLiterals> | undefined;
  return (options, context) => {
    if (containsReservedBinding(options) || containsReservedBinding(snapshot.defaults))
      return Result.fail(fail(["options"], "Recipe options cannot contain reserved binding objects."));
    const structure = plain.validate();
    if (Result.isFailure(structure)) return Result.fail(structure.failure);
    const validated = plain.render(options);
    if (Result.isFailure(validated) && validated.failure.reason === "budget-exceeded")
      return Result.fail(validated.failure);
    authoredCompilation ??= compileAuthoredLiterals();
    if (Result.isFailure(authoredCompilation)) return Result.fail(authoredCompilation.failure);
    const { root, literals, sourcePaths } = authoredCompilation.success;
    const pendingSites: ParsedPendingSite[] = [];
    const bindings = { options: { ...snapshot.defaults, ...options } };
    const evaluate = (node: ExpressionNode): Result.Result<unknown, RecipeSnapshotError> => {
      switch (node.kind) {
        case "Literal": {
          const literal = literals.get(node);
          if (literal !== undefined) pendingSites.push(...literal.sites);
          return Result.succeed(literal?.value ?? node.value);
        }
        case "ObjectLiteral": {
          const entries: [string, unknown][] = [];
          for (const entry of node.entries) {
            const result = evaluate(entry.value);
            if (Result.isFailure(result)) return result;
            entries.push([entry.key, result.success]);
          }
          const value = Object.fromEntries(entries);
          return containsReservedBinding(value)
            ? Result.fail(
                fail(
                  sourcePaths.get(node) ?? [],
                  "Snapshot literal objects cannot construct reserved bindings.",
                ),
              )
            : Result.succeed(value);
        }
        case "ArrayLiteral": {
          const values: unknown[] = [];
          for (const child of node.elements) {
            const result = evaluate(child);
            if (Result.isFailure(result)) return result;
            values.push(result.success);
          }
          return Result.succeed(values);
        }
        case "Conditional": {
          const test = evaluateExpressionEither(node.test, bindings, { budget: SNAPSHOT_RENDER_BUDGET });
          if (Result.isFailure(test)) return Result.fail(fail([], test.failure.message));
          return evaluate(test.success ? node.consequent : node.alternate);
        }
        case "Call":
        case "Path":
        case "Access":
          return evaluateExpressionEither(node, bindings, { budget: SNAPSHOT_RENDER_BUDGET }).pipe(
            Result.mapError((error) => fail(sourcePaths.get(node) ?? [], error.message)),
          );
        default:
          return node satisfies never;
      }
    };
    const rendered = evaluate(root);
    if (Result.isFailure(rendered)) return Result.fail(rendered.failure);
    if (Result.isFailure(validated)) return Result.fail(validated.failure);
    if (containsReservedBinding(rendered.success))
      return Result.fail(fail([], "Snapshot output contains reserved binding objects."));
    const document = Schema.decodeUnknownResult(LandofileSourceValue)(rendered.success);
    if (Result.isFailure(document)) return Result.fail(fail([], "Snapshot output must be finite JSON data."));
    return Result.succeed(
      ComposedCompiledLandofile.make({
        stage: "composed",
        document: document.success,
        pendingSites,
        context,
      }),
    );
  };
};
