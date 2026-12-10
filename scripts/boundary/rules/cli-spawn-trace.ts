import { dirname, join, normalize } from "node:path/posix";

import ts from "@typescript/typescript6";

import { resolveFile } from "../graph.ts";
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

/** `process.execPath`, `"bun"`, or a fallback chain of them. */
const isBun = (input: ts.Expression): boolean => {
  const node = unwrap(input);
  if (ts.isStringLiteral(node)) return node.text === "bun";
  if (ts.isBinaryExpression(node)) return isBun(node.left) || isBun(node.right);
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "execPath" &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "process"
  );
};

interface Located {
  readonly file: string;
  readonly node: ts.Expression;
}

type Check = (file: string, node: ts.Expression) => Promise<boolean>;

/**
 * Decides whether an expression names the Lando CLI (a path or program) or an argv that launches it,
 * tracing identifiers through lexical bindings, assignments, relative imports, helper return values,
 * and the arguments every caller passes to a parameter. Destructuring and object properties are not
 * traced.
 */
export const makeCliTracer = (context: ProgramContext) => {
  const known = new Set(context.files.map((file) => file.relativePath));
  const seen = new Set<ts.Node>();

  /** Answers false for a node already being checked, so a binding that refers to itself terminates. */
  const acyclic =
    (check: Check): Check =>
    async (file, input) => {
      const node = unwrap(input);
      if (seen.has(node)) return false;
      seen.add(node);
      try {
        return await check(file, node);
      } finally {
        seen.delete(node);
      }
    };

  const resolveModule = (from: string, specifier: string): string | undefined =>
    specifier.startsWith(".") ? resolveFile(normalize(join(dirname(from), specifier)), known) : undefined;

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

  /** The binding `identifier` resolves to and the file that declares it, following a relative import. */
  const locate = async (
    file: string,
    identifier: ts.Identifier,
  ): Promise<{ readonly where: string; readonly binding: Binding | undefined }> => {
    const binding = bindingOf(identifier);
    if (binding?.kind !== "import") return { where: file, binding };
    const target = resolveModule(file, binding.specifier);
    if (target === undefined) return { where: file, binding: undefined };
    return { where: target, binding: await exportedBinding(target, binding.name) };
  };

  /** The expressions `identifier` can hold: what is assigned to it, or what each caller passes for it. */
  const heldBy = async (file: string, identifier: ts.Identifier): Promise<readonly Located[]> => {
    const { where, binding } = await locate(file, identifier);
    switch (binding?.kind) {
      case undefined:
      case "import":
      case "function":
        return [];
      case "values":
        return binding.values.map((node) => ({ file: where, node }));
      case "parameter":
        return argumentsFor(where, binding.fn, binding.index);
    }
  };

  /** The expressions a call to `callee` can return. */
  const returnedBy = async (file: string, callee: ts.Identifier): Promise<readonly Located[]> => {
    const { where, binding } = await locate(file, callee);
    return binding?.kind === "function"
      ? returnedValues(binding.fn).map((node) => ({ file: where, node }))
      : [];
  };

  const anyOf = async (candidates: readonly Located[], check: Check): Promise<boolean> => {
    for (const candidate of candidates) if (await check(candidate.file, candidate.node)) return true;
    return false;
  };

  /** True when `node` evaluates to a path or program name that runs Lando. */
  const namesCli: Check = acyclic(async (file, node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return CLI_PATH.test(node.text);
    if (ts.isConditionalExpression(node)) {
      return (await namesCli(file, node.whenTrue)) || namesCli(file, node.whenFalse);
    }
    if (ts.isBinaryExpression(node)) return (await namesCli(file, node.left)) || namesCli(file, node.right);
    if (ts.isIdentifier(node)) return anyOf(await heldBy(file, node), namesCli);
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
    return ts.isIdentifier(node.expression) && anyOf(await returnedBy(file, node.expression), namesCli);
  });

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

  /** True when the argv `node` runs Lando: directly, as the script Bun runs, or in a script Bun evaluates. */
  const launchesCli: Check = acyclic(async (file, node) => {
    if (ts.isConditionalExpression(node)) {
      return (await launchesCli(file, node.whenTrue)) || launchesCli(file, node.whenFalse);
    }
    if (ts.isIdentifier(node)) return anyOf(await heldBy(file, node), launchesCli);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      return anyOf(await returnedBy(file, node.expression), launchesCli);
    }
    if (!ts.isArrayLiteralExpression(node)) return false;
    const [first, ...rest] = node.elements;
    if (first === undefined) return false;
    if (ts.isSpreadElement(first)) return launchesCli(file, first.expression);
    return isBun(first) ? bunLaunchesCli(file, rest) : namesCli(file, first);
  });

  return { launchesCli };
};
