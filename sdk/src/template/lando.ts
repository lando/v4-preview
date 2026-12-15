import { Effect, Result } from "effect";
import {
  type EvaluateExpressionOptions,
  makeWholeFileExpressionEvaluator,
} from "../expressions/evaluator.ts";
import type { ExpressionContext, ExpressionNode } from "../expressions/index.ts";
import { isReservedValueIdentifier, parseExpressionNodeEither } from "../expressions/parser.ts";
import { scanInterpolationEnd, startsWithBlockKeyword } from "../expressions/tag-scanner.ts";
import type { TemplateRenderContext } from "../schema/template.ts";
import { TemplateCompileError, type TemplateEngine, TemplateRenderError } from "./contracts.ts";

type Position = { readonly line: number; readonly column: number };
type Expr = { readonly node: ExpressionNode; readonly position: Position };
type Node =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "trim-left" }
  | { readonly kind: "value"; readonly value: Expr }
  | { readonly kind: "if"; readonly branches: Array<{ condition?: Expr; body: Node[] }> }
  | {
      readonly kind: "for";
      readonly value: Expr;
      readonly item: string;
      readonly key?: string;
      readonly body: Node[];
    };

const forbiddenMember = (name: string): boolean => ["__proto__", "constructor", "prototype"].includes(name);
const invalidBinding = (name: string): boolean =>
  forbiddenMember(name) || isReservedValueIdentifier(name) || startsWithBlockKeyword(name);

const MAX_DEPTH = 64;
const MAX_STEPS = 100000;
const MAX_OUTPUT = 4 * 1024 * 1024;
const budget = { maxSteps: 100000, maxDepth: 128, maxOutputBytes: MAX_OUTPUT, maxCollectionSize: 10000 };
const positions = (source: string) => {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === "\r" && source[i + 1] === "\n") {
      starts.push(i + 2);
      i += 1;
    } else if (source[i] === "\n" || source[i] === "\r") starts.push(i + 1);
  }
  return (offset: number): Position => {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if ((starts[mid] ?? 0) <= offset) low = mid;
      else high = mid;
    }
    return { line: low + 1, column: offset - (starts[low] ?? 0) + 1 };
  };
};

class LocatedError extends Error {
  constructor(
    message: string,
    readonly position: Position,
    readonly original?: unknown,
  ) {
    super(message);
  }
}

function parse(source: string, id: string): Node[] {
  const root: Node[] = [];
  const locate = positions(source);
  let body = root;
  const stack: Array<{ node: Extract<Node, { kind: "if" | "for" }>; parent: Node[]; hasElse: boolean }> = [];
  let cursor = 0;
  let trimNext = false;
  const addText = (text: string) => {
    const value = trimNext ? text.replace(/^\s+/u, "") : text;
    trimNext = false;
    if (value) body.push({ kind: "text", value });
  };
  const expression = (text: string, pos: Position): Expr => {
    const result = parseExpressionNodeEither(text, {
      filePath: id,
      line: pos.line,
      column: pos.column,
    });
    if (Result.isFailure(result)) {
      const failure = result.failure;
      throw new LocatedError(
        failure.message,
        { line: failure.line ?? pos.line, column: failure.column ?? pos.column },
        failure,
      );
    }
    return { node: result.success, position: pos };
  };
  while (cursor < source.length) {
    const open = source.indexOf("{{", cursor);
    if (open < 0) {
      addText(source.slice(cursor));
      break;
    }
    addText(source.slice(cursor, open));
    if (source.startsWith("{{{{", open)) {
      addText("{{");
      cursor = open + 4;
      continue;
    }
    const pos = locate(open);
    if (source.startsWith("{{#", open)) {
      const end = source.indexOf("#}}", open + 3);
      if (end < 0) throw new LocatedError("Unterminated expression comment.", pos);
      cursor = end + 3;
      continue;
    }
    let begin = open + 2;
    const left = source[begin] === "-";
    if (left) begin += 1;
    const found = scanInterpolationEnd(source, begin);
    if (found === undefined) throw new LocatedError("Unterminated template tag.", pos);
    const { end, trimRight: right } = found;
    if (left) body.push({ kind: "trim-left" });
    const untrimmed = source.slice(begin, end);
    const tag = untrimmed.trim();
    const tagStart = begin + untrimmed.length - untrimmed.trimStart().length;
    cursor = end + (right ? 3 : 2);
    trimNext = right;
    if (/^if\s+/u.test(tag)) {
      if (stack.length >= MAX_DEPTH) throw new LocatedError("Template nesting limit exceeded.", pos);
      const branch = { condition: expression(tag.slice(3), locate(tagStart + 3)), body: [] as Node[] };
      const node: Extract<Node, { kind: "if" }> = { kind: "if", branches: [branch] };
      body.push(node);
      stack.push({ node, parent: body, hasElse: false });
      body = branch.body;
    } else if (/^else\s+if\s+/u.test(tag)) {
      const top = stack.at(-1);
      if (top?.node.kind !== "if" || top.hasElse) throw new LocatedError("Unexpected else if.", pos);
      const condition = tag.replace(/^else\s+if\s+/u, "");
      const branch = {
        condition: expression(condition, locate(tagStart + tag.length - condition.length)),
        body: [] as Node[],
      };
      top.node.branches.push(branch);
      body = branch.body;
    } else if (tag === "else") {
      const top = stack.at(-1);
      if (top?.node.kind !== "if" || top.hasElse) throw new LocatedError("Unexpected else.", pos);
      top.hasElse = true;
      const branch = { body: [] as Node[] };
      top.node.branches.push(branch);
      body = branch.body;
    } else if (/^for\s+/u.test(tag)) {
      if (stack.length >= MAX_DEPTH) throw new LocatedError("Template nesting limit exceeded.", pos);
      const match =
        /^for\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*,\s*([A-Za-z_][A-Za-z0-9_]*))?\s+in\s+([\s\S]+)$/u.exec(tag);
      if (!match?.[1] || !match[3]) throw new LocatedError("Invalid for block.", pos);
      for (const name of [match[1], match[2]]) {
        if (name !== undefined && invalidBinding(name))
          throw new LocatedError(`"${name}" cannot be used as a loop variable.`, pos);
      }
      if (match[1] === match[2]) throw new LocatedError("Loop variables must have different names.", pos);
      const node: Extract<Node, { kind: "for" }> = {
        kind: "for",
        item: match[1],
        ...(match[2] ? { key: match[2] } : {}),
        value: expression(match[3], locate(tagStart + tag.length - match[3].length)),
        body: [],
      };
      body.push(node);
      stack.push({ node, parent: body, hasElse: false });
      body = node.body;
    } else if (tag === "end") {
      const top = stack.pop();
      if (!top) throw new LocatedError("Unexpected end.", pos);
      body = top.parent;
    } else if (startsWithBlockKeyword(tag)) {
      throw new LocatedError("Invalid block tag.", pos);
    } else body.push({ kind: "value", value: expression(tag, locate(tagStart)) });
  }
  if (stack.length) throw new LocatedError("Unclosed template block.", locate(source.length));
  return root;
}

function render(
  nodes: Node[],
  context: TemplateRenderContext,
  id: string,
  helpers: EvaluateExpressionOptions["helperOverrides"],
): string {
  // Auxiliary templates receive precisely their caller-supplied scopes; the
  // implicit host environment is available only to Landofile rendering.
  const base: Record<string, unknown> = Object.create(null);
  if (context.scope === "landofile") {
    base.env = context.env;
    if (context.global !== undefined) base.global = context.global;
    if (context.landofile !== undefined) base.landofile = context.landofile;
  }
  for (const [key, value] of Object.entries(context.vars ?? {})) {
    if (forbiddenMember(key)) throw new LocatedError("Invalid template variable.", { line: 1, column: 1 });
    base[key] = value;
  }
  base.vars = context.vars ?? {};
  const utf8 = new TextEncoder();
  let output = "";
  // Only a complete braced parameter in one authored span stays active.
  // Everything assembled across render nodes is data.
  const authoredShellOpeners = context.scope === "landofile" ? new Set<number>() : undefined;
  let steps = 0;
  let bytes = 0;
  const evaluateExpression = makeWholeFileExpressionEvaluator(budget, id, helpers);
  const evaluate = (
    expr: Expr,
    bindings: Record<string, unknown>,
    mode: "text" | "condition" | "collection",
  ) => {
    const result = evaluateExpression(expr.node, bindings as ExpressionContext, mode);
    if (Result.isFailure(result))
      throw new LocatedError(result.failure.message, expr.position, result.failure);
    return result.success;
  };
  const append = (value: string, authored = false) => {
    if (authored && authoredShellOpeners !== undefined) {
      const finalClose = value.lastIndexOf("}");
      for (const match of value.matchAll(/\$\{/gu)) {
        if (match.index >= finalClose) break;
        authoredShellOpeners.add(output.length + match.index);
      }
    }
    bytes += utf8.encode(value).length;
    if (bytes > MAX_OUTPUT) throw new LocatedError("Template output limit exceeded.", { line: 1, column: 1 });
    output += value;
  };
  const walk = (parts: Node[], bindings: Record<string, unknown>): void => {
    for (const node of parts) {
      if (++steps > MAX_STEPS)
        throw new LocatedError("Template evaluation limit exceeded.", { line: 1, column: 1 });
      if (node.kind === "text") append(node.value, true);
      else if (node.kind === "trim-left") {
        const trimmed = output.trimEnd();
        bytes -= utf8.encode(output.slice(trimmed.length)).length;
        output = trimmed;
      } else if (node.kind === "value") append(evaluate(node.value, bindings, "text") as string);
      else if (node.kind === "if") {
        for (const branch of node.branches) {
          if (!branch.condition || evaluate(branch.condition, bindings, "condition")) {
            walk(branch.body, bindings);
            break;
          }
        }
      } else {
        const value = evaluate(node.value, bindings, "collection");
        let entries: Array<[string | number, unknown]>;
        if (Array.isArray(value)) entries = value.map((v, i) => [i, v]);
        else if (value !== null && typeof value === "object") entries = Object.entries(value);
        else throw new LocatedError("For blocks require an array or object.", node.value.position);
        if (entries.length > 10000)
          throw new LocatedError("Template collection limit exceeded.", node.value.position);
        for (const [key, item] of entries) {
          if (++steps > MAX_STEPS)
            throw new LocatedError("Template evaluation limit exceeded.", node.value.position);
          const nested = Object.assign(Object.create(null), bindings);
          nested[node.item] = item;
          if (node.key) nested[node.key] = key;
          walk(node.body, nested);
        }
      }
    }
  };
  walk(nodes, base);
  if (authoredShellOpeners === undefined) return output;
  // Spell literal openers the same way as ordinary Landofile authoring. The
  // canonical value parser removes this escaping without reinterpreting it.
  return output.replace(/\{\{|\$\{/gu, (opener, offset: number) =>
    opener === "{{" ? "{{{{" : authoredShellOpeners.has(offset) ? opener : "$${",
  );
}

export const landoTemplateEngine = {
  id: "lando",
  extensions: [".tmpl"],
  capabilities: { wholeFile: true, stringInterpolation: true, partials: false, unsafe: false },
  compile(input, helpers?: EvaluateExpressionOptions["helperOverrides"]) {
    return Effect.try({
      try: () => {
        const nodes = parse(input.source, input.id);
        return {
          engineId: "lando",
          sourceId: input.id,
          run: (context: TemplateRenderContext) => render(nodes, context, input.id, helpers),
        };
      },
      catch: (cause) =>
        new TemplateCompileError({
          message: cause instanceof Error ? cause.message : "Template compilation failed.",
          engineId: "lando",
          sourceId: input.id,
          line: cause instanceof LocatedError ? cause.position.line : undefined,
          column: cause instanceof LocatedError ? cause.position.column : undefined,
          cause,
        }),
    });
  },
  render(template, context) {
    return Effect.try({
      try: () => template.run(context),
      catch: (cause) =>
        new TemplateRenderError({
          message: cause instanceof Error ? cause.message : "Template rendering failed.",
          engineId: "lando",
          sourceId: template.sourceId,
          line: cause instanceof LocatedError ? cause.position.line : undefined,
          column: cause instanceof LocatedError ? cause.position.column : undefined,
          cause,
        }),
    });
  },
} satisfies TemplateEngine;
