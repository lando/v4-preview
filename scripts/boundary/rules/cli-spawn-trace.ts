import { dirname, join, normalize } from "node:path/posix";

import ts from "@typescript/typescript6";

import type { ProgramContext } from "../types.ts";
import {
  type Binding,
  type FunctionLike,
  bindingOf,
  calleeName,
  callsTo,
  functionName,
  isExported,
  returnedValues,
  statementBinding,
  unwrap,
} from "./cli-spawn-bindings.ts";

/** A path or program name that runs Lando: the source entry, or a binary named `lando`. */
const CLI_PATH = /(?:^|[\\/])(?:bin[\\/]lando\.ts|lando(?:\.exe)?)$/u;
/** Calls whose result names the path their last argument names. */
const PATH_CALLS = new Set(["join", "resolve", "fileURLToPath", "realpath", "realpathSync", "which"]);
/** Test helpers whose result is a compiled Lando binary. */
const CLI_PRODUCERS = new Set(["ensureCompiledCli"]);
/** Bun flags whose value is a script to evaluate. */
const EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);
/** Source text that runs Lando in-process: the CLI entry or a Lando runtime. */
const RUNS_LANDO = /\b(?:runCli|makeLandoRuntime|openLandoRuntime)\s*\(/u;

/** The literal text of a script argument, without its interpolated values. */
const scriptText = (input: ts.Expression): string | undefined => {
  const node = unwrap(input);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("");
  }
  if (!ts.isIdentifier(node)) return undefined;
  const binding = bindingOf(node);
  return binding?.kind === "values" ? binding.values.map(scriptText).join("\n") : undefined;
};

interface Located {
  readonly file: string;
  readonly node: ts.Expression;
}

/**
 * Decides whether an expression names the Lando CLI (a path or program) or an argv that launches it,
 * tracing identifiers through lexical bindings, assignments, relative imports, helper return values,
 * and the arguments every caller passes to a parameter. Destructuring and object properties are not
 * traced.
 */
export const makeCliTracer = (context: ProgramContext) => {
  const known = new Set(context.files.map((file) => file.relativePath));
  const seen = new Set<ts.Node>();

  const resolveModule = (from: string, specifier: string): string | undefined => {
    if (!specifier.startsWith(".")) return undefined;
    const base = normalize(join(dirname(from), specifier));
    return [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((path) => known.has(path));
  };

  const exportedBinding = async (file: string, name: string): Promise<Binding | undefined> => {
    const source = await context.sourceFile(file);
    for (const statement of source.statements) {
      const binding = statementBinding(statement, name, source);
      if (binding !== undefined && binding.kind !== "import") return binding;
    }
    return undefined;
  };

  /** Every argument a caller passes for `fn`'s parameter `index`, here and in importing files. */
  const argumentsFor = async (file: string, fn: FunctionLike, index: number): Promise<readonly Located[]> => {
    const name = functionName(fn);
    const fallback = fn.parameters[index]?.initializer;
    const take = (where: string, calls: readonly ts.CallExpression[]): Located[] =>
      calls.flatMap((call) => (call.arguments[index] ? [{ file: where, node: call.arguments[index] }] : []));
    const located = [
      ...(fallback ? [{ file, node: fallback }] : []),
      ...(name === undefined ? [] : take(file, callsTo(name, fn.getSourceFile()))),
    ];
    if (name === undefined || !isExported(fn)) return located;
    for (const importer of context.files) {
      if (importer.relativePath === file || !(await context.text(importer)).includes(name)) continue;
      const source = await context.sourceFile(importer);
      for (const statement of source.statements) {
        const binding = statementBinding(statement, name, source);
        if (binding?.kind === "import" && resolveModule(importer.relativePath, binding.specifier) === file) {
          located.push(...take(importer.relativePath, callsTo(name, source)));
        }
      }
    }
    return located;
  };

  const anyOf = async (
    candidates: readonly Located[],
    test: (file: string, node: ts.Expression) => Promise<boolean>,
  ): Promise<boolean> => {
    for (const candidate of candidates) if (await test(candidate.file, candidate.node)) return true;
    return false;
  };

  /** Follows an identifier to the expressions it can hold, then applies `test` to each. */
  const throughIdentifier = async (
    file: string,
    identifier: ts.Identifier,
    test: (file: string, node: ts.Expression) => Promise<boolean>,
    onFunction: (file: string, fn: FunctionLike) => Promise<boolean>,
  ): Promise<boolean> => {
    let binding = bindingOf(identifier);
    let where = file;
    if (binding?.kind === "import") {
      const target = resolveModule(file, binding.specifier);
      if (target === undefined) return false;
      binding = await exportedBinding(target, binding.name);
      where = target;
    }
    switch (binding?.kind) {
      case undefined:
      case "import":
        return false;
      case "values":
        return anyOf(
          binding.values.map((node) => ({ file: where, node })),
          test,
        );
      case "parameter":
        return anyOf(await argumentsFor(where, binding.fn, binding.index), test);
      case "function":
        return onFunction(where, binding.fn);
    }
  };

  const returnsOf =
    (test: (file: string, node: ts.Expression) => Promise<boolean>) =>
    (file: string, fn: FunctionLike): Promise<boolean> =>
      anyOf(
        returnedValues(fn).map((node) => ({ file, node })),
        test,
      );

  /** True when `input` evaluates to a path or program name that runs Lando. */
  const namesCli = async (file: string, input: ts.Expression): Promise<boolean> => {
    const node = unwrap(input);
    if (seen.has(node)) return false;
    seen.add(node);
    try {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
        return CLI_PATH.test(node.text);
      if (ts.isTemplateExpression(node)) {
        const last = node.templateSpans.at(-1);
        if (last === undefined) return CLI_PATH.test(node.head.text);
        return last.literal.text === "" ? namesCli(file, last.expression) : CLI_PATH.test(last.literal.text);
      }
      if (ts.isConditionalExpression(node)) {
        return (await namesCli(file, node.whenTrue)) || namesCli(file, node.whenFalse);
      }
      if (ts.isBinaryExpression(node)) return (await namesCli(file, node.left)) || namesCli(file, node.right);
      if (ts.isIdentifier(node)) return throughIdentifier(file, node, namesCli, returnsOf(namesCli));
      if (ts.isPropertyAccessExpression(node)) {
        if (node.name.text === "LANDO_TEST_COMPILED_CLI") return true;
        return ["pathname", "href"].includes(node.name.text) && namesCli(file, node.expression);
      }
      if (ts.isNewExpression(node)) {
        const [path] = node.arguments ?? [];
        return calleeName(node) === "URL" && path !== undefined && namesCli(file, path);
      }
      if (!ts.isCallExpression(node)) return false;
      const name = calleeName(node);
      if (name !== undefined && CLI_PRODUCERS.has(name)) return true;
      const last = node.arguments.at(-1);
      if (name !== undefined && PATH_CALLS.has(name)) return last !== undefined && namesCli(file, last);
      return ts.isIdentifier(node.expression)
        ? throughIdentifier(file, node.expression, async () => false, returnsOf(namesCli))
        : false;
    } finally {
      seen.delete(node);
    }
  };

  /** `process.execPath`, `"bun"`, `Bun.which("bun")`, or a fallback chain of them. */
  const isBun = (input: ts.Expression): boolean => {
    const node = unwrap(input);
    if (ts.isStringLiteral(node)) return node.text === "bun";
    if (ts.isBinaryExpression(node)) return isBun(node.left) || isBun(node.right);
    if (ts.isCallExpression(node)) {
      const [program] = node.arguments;
      return calleeName(node) === "which" && program !== undefined && isBun(program);
    }
    return (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "execPath" &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "process"
    );
  };

  /**
   * Whether a Bun argv runs Lando: `run`, flags, and the value after a flag are skipped, and the
   * first other argument is the subcommand or script Bun runs. An evaluated script runs Lando when
   * its source calls the CLI entry or builds a Lando runtime.
   */
  const bunLaunchesCli = async (file: string, rest: readonly ts.Expression[]): Promise<boolean> => {
    let flagValue = false;
    let evaluated = false;
    for (const element of rest) {
      if (ts.isSpreadElement(element) || (ts.isStringLiteral(element) && element.text === "run")) continue;
      if (ts.isStringLiteral(element) && element.text.startsWith("-")) {
        flagValue = !element.text.includes("=");
        evaluated = EVAL_FLAGS.has(element.text);
        continue;
      }
      if (evaluated) return RUNS_LANDO.test(scriptText(element) ?? "");
      if (await namesCli(file, element)) return true;
      if (!flagValue) return false;
      flagValue = false;
    }
    return false;
  };

  /** True when the argv `input` runs Lando: directly, as the script Bun runs, or in a script Bun evaluates. */
  const launchesCli = async (file: string, input: ts.Expression): Promise<boolean> => {
    const node = unwrap(input);
    if (seen.has(node)) return false;
    seen.add(node);
    try {
      if (ts.isConditionalExpression(node)) {
        return (await launchesCli(file, node.whenTrue)) || launchesCli(file, node.whenFalse);
      }
      if (ts.isIdentifier(node)) return throughIdentifier(file, node, launchesCli, returnsOf(launchesCli));
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        return throughIdentifier(file, node.expression, async () => false, returnsOf(launchesCli));
      }
      if (!ts.isArrayLiteralExpression(node)) return false;
      const [first, ...rest] = node.elements;
      if (first === undefined) return false;
      if (ts.isSpreadElement(first)) return launchesCli(file, first.expression);
      return isBun(first) ? bunLaunchesCli(file, rest) : namesCli(file, first);
    } finally {
      seen.delete(node);
    }
  };

  return { launchesCli };
};
