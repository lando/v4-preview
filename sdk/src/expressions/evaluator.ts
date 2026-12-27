import { Effect, Predicate, Result } from "effect";

import {
  ConfigExpressionError,
  LandofileExpressionEvalError,
  LandofileExpressionForbiddenError,
  LandofileLoadLimitError,
  LandofileLoadOutsideRootError,
} from "../errors/index.ts";
import { type EnvironmentValue, normalizeEnvironmentValue } from "../schema/environment-value.ts";
import { numberText } from "../yaml/index.ts";
import type {
  ExpressionNode,
  ExpressionTemplate,
  PathExpressionNode,
  PathSegment,
  ShellParamSegment,
} from "./ast.ts";
import {
  bindingExpressionError,
  concatenateEnvironmentValues,
  containsReservedBinding,
  encodeEnvironmentComponent,
  isEnvironmentBinding,
} from "./bindings.ts";
import type { ExpressionContext } from "./context.ts";
import { isExpressionIdentifier } from "./identifier.ts";

/** Opt-in limits for one evaluation, shared across all template interpolations. */
export interface EvaluationBudget {
  /** Maximum evaluated AST nodes plus collection elements processed by helpers. */
  readonly maxSteps: number;
  /** Maximum active AST node evaluations, with the root at depth one. */
  readonly maxDepth: number;
  /** Maximum UTF-8 bytes in the JSON-serialized final result. */
  readonly maxOutputBytes: number;
  /** Maximum array length or record key count produced by a literal or helper. */
  readonly maxCollectionSize: number;
}

export interface EvaluateExpressionOptions {
  readonly path?: ConfigExpressionError["path"] | undefined;
  readonly expression?: string | undefined;
  readonly filePath?: string | undefined;
  readonly helperOverrides?: Readonly<Record<string, ExpressionHelperOverride>> | undefined;
  readonly budget?: EvaluationBudget;
  /** Diagnostic-only projection for callers that lower authored paths before evaluation. */
  readonly authoredPath?: (path: PathExpressionNode) => PathExpressionNode | undefined;
}

export type ExpressionHelperOverride = (
  args: ReadonlyArray<unknown>,
  options: EvaluateExpressionOptions,
) => unknown;

export type LandofileExpressionEvaluationError =
  | ConfigExpressionError
  | LandofileExpressionForbiddenError
  | LandofileExpressionEvalError
  | LandofileLoadLimitError
  | LandofileLoadOutsideRootError;

type ResolvedValue = unknown;
type Helper = (
  args: ReadonlyArray<ResolvedValue>,
  state: EvaluationState,
  nodes?: readonly ExpressionNode[],
) => ResolvedValue;

type MissingRead = {
  readonly value: typeof MISSING | undefined;
  readonly path: PathExpressionNode;
};

interface EvaluationState {
  readonly context: ExpressionContext;
  readonly options: EvaluateExpressionOptions;
  readonly missingReads: Map<symbol, MissingRead>;
  readonly budget?: BudgetState;
}

/** Mutable counters belong to a single synchronous evaluation, never a reusable Effect. */
interface BudgetState {
  readonly limits: EvaluationBudget;
  steps: number;
  depth: number;
}

const evaluationState = (
  context: ExpressionContext,
  options: EvaluateExpressionOptions,
): EvaluationState => ({
  context,
  options,
  missingReads: new Map(),
  ...(options.budget === undefined ? {} : { budget: { limits: options.budget, steps: 0, depth: 0 } }),
});

const checkBudget = (name: keyof EvaluationBudget, amount: number, state: EvaluationState): void => {
  if (state.budget !== undefined && amount > state.budget.limits[name]) {
    throw evalError(`Expression budget exceeded (${name}).`, state.options);
  }
};

const countSteps = (state: EvaluationState, amount = 1): void => {
  if (state.budget === undefined) return;
  state.budget.steps += amount;
  checkBudget("maxSteps", state.budget.steps, state);
};

const checkCollections = (value: unknown, state: EvaluationState): unknown => {
  if (state.budget === undefined) return value;
  const pending = [value];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!isRecordLike(current) || seen.has(current)) continue;
    seen.add(current);
    checkBudget(
      "maxCollectionSize",
      Array.isArray(current) ? current.length : Object.keys(current).length,
      state,
    );
    for (const key of Object.keys(current)) {
      const child = current[key];
      if (isRecordLike(child)) pending.push(child);
    }
  }
  return value;
};

const checkOutput = (value: unknown, state: EvaluationState): unknown => {
  checkCollections(value, state);
  if (state.budget !== undefined) {
    const encoded = encodeJson(value, state);
    checkBudget("maxOutputBytes", new TextEncoder().encode(encoded).length, state);
  }
  return value;
};

interface SemverVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const MISSING = Symbol("lando.expression.missing");
const BLOCKED_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const FORBIDDEN_HELPERS = new Set([
  "load",
  "import",
  "text",
  "bytes",
  "hash",
  "which",
  "glob",
  "fs.exists",
  "fs.isFile",
  "fs.isDir",
  "fs.size",
]);
const UNSUPPORTED_DECODERS = new Set([
  "yaml",
  "fromYaml",
  "fromToml",
  "json5",
  "fromJson5",
  "jsonc",
  "fromJsonc",
  "jsonl",
  "fromJsonl",
]);
const EVAL_REMEDIATION = "Check what values are available where this expression runs.";
const FORBIDDEN_REMEDIATION =
  "Use a pre-materialized value from the expression context instead of this helper.";
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = new Map([...BASE64_ALPHABET].map((char, index) => [char, index] as const));

const missingRead = (value: ResolvedValue, state: EvaluationState): MissingRead | undefined =>
  typeof value === "symbol" ? state.missingReads.get(value) : undefined;
const isUnavailable = (value: ResolvedValue, state: EvaluationState): boolean =>
  value === MISSING || value === undefined || missingRead(value, state) !== undefined;
const isRecordLike = (value: unknown): value is Record<string, unknown> => Predicate.isObjectOrArray(value);

const optionalFilePath = (options: EvaluateExpressionOptions): { readonly filePath?: string } =>
  options.filePath === undefined ? {} : { filePath: options.filePath };

const evalError = (message: string, options: EvaluateExpressionOptions): LandofileExpressionEvalError =>
  new LandofileExpressionEvalError({
    message,
    ...optionalFilePath(options),
    remediation: EVAL_REMEDIATION,
  });

const pathText = (path: PathExpressionNode): string | undefined => {
  let text = path.head;
  for (const part of path.segments) {
    switch (part.type) {
      case "prop":
        text += `.${part.name}`;
        break;
      case "key":
        text += isExpressionIdentifier(part.key) ? `.${part.key}` : `[${JSON.stringify(part.key)}]`;
        break;
      case "index":
        text += `[${numberText(part.index)}]`;
        break;
      case "dynamic":
        return undefined;
    }
  }
  return text;
};

const missingInvocationInput = (
  path: PathExpressionNode | undefined,
  context: ExpressionContext,
): string | undefined => {
  if (path?.head !== "flags" && path?.head !== "args") return undefined;
  const [first] = path.segments;
  if (first === undefined || first.type === "dynamic") return path.head;
  const name = first.type === "prop" ? first.name : first.type === "key" ? first.key : String(first.index);
  return Object.hasOwn(context[path.head] ?? {}, name) ? undefined : `${path.head}.${name}`;
};

const missingError = (value: ResolvedValue, state: EvaluationState): LandofileExpressionEvalError => {
  const { options } = state;
  const path = missingRead(value, state)?.path;
  const authored =
    path === undefined || options.authoredPath === undefined ? path : options.authoredPath(path);
  const reference = authored === undefined ? undefined : pathText(authored);
  const missingInput = missingInvocationInput(authored, state.context);
  const [member] = authored?.segments ?? [];
  const envName =
    authored?.head === "env" && authored.segments.length === 1
      ? member?.type === "prop"
        ? member.name
        : member?.type === "key" && isExpressionIdentifier(member.key)
          ? member.key
          : undefined
      : undefined;
  const [service, fact] = authored?.head === "services" ? authored.segments : [];
  const readsConnectionUrl =
    (fact?.type === "prop" && fact.name === "connectionUrl") ||
    (fact?.type === "key" && fact.key === "connectionUrl");
  const connectionUrlService =
    authored === undefined || service === undefined || !readsConnectionUrl
      ? undefined
      : pathText({ ...authored, segments: [service] });
  const credentialField = options.path?.[0] === "services" && options.path[2] === "creds";
  return new LandofileExpressionEvalError({
    message:
      reference === undefined
        ? "The expression needs a value that is not available."
        : envName === undefined
          ? `${reference} is not available.`
          : `${reference} is not set.`,
    ...optionalFilePath(options),
    missingValue: reference ?? null,
    ...(missingInput === undefined ? {} : { missingInput }),
    remediation:
      envName === undefined
        ? connectionUrlService === undefined
          ? EVAL_REMEDIATION
          : `Check the service name. If its type has no connectionUrl, as with mssql, build the URL from ${connectionUrlService}.creds and ${connectionUrlService}.port.`
        : credentialField
          ? `Set ${envName} in the host environment.`
          : `Set ${envName}, or give a default, such as default(${reference}, '0').`,
  });
};

const forbiddenError = (
  helper: string,
  options: EvaluateExpressionOptions,
): LandofileExpressionForbiddenError =>
  new LandofileExpressionForbiddenError({
    message: `Expression helper "${helper}" is not available in the sandboxed evaluator.`,
    helper,
    ...optionalFilePath(options),
    remediation: FORBIDDEN_REMEDIATION,
  });

const unsupportedDecoderError = (
  helper: string,
  options: EvaluateExpressionOptions,
): LandofileExpressionEvalError =>
  evalError(`Decoder "${helper}" is not supported in the sandboxed evaluator.`, options);

const isEvaluationError = (cause: unknown): cause is LandofileExpressionEvaluationError =>
  cause instanceof ConfigExpressionError ||
  cause instanceof LandofileExpressionForbiddenError ||
  cause instanceof LandofileExpressionEvalError ||
  cause instanceof LandofileLoadLimitError ||
  cause instanceof LandofileLoadOutsideRootError;

const wrapUnknownEvaluationError = (
  options: EvaluateExpressionOptions,
  cause: unknown,
): LandofileExpressionEvaluationError =>
  isEvaluationError(cause)
    ? cause instanceof ConfigExpressionError && cause.path.length === 0
      ? new ConfigExpressionError({
          ...cause,
          message: cause.message,
          path: options.path ?? [],
          filePath: options.filePath ?? "",
          expression: options.expression ?? "",
        })
      : cause
    : evalError("Failed to evaluate Landofile expression in the sandboxed evaluator.", options);

const assertArgCount = (
  helper: string,
  args: ReadonlyArray<ResolvedValue>,
  state: EvaluationState,
  min: number,
  max = min,
): void => {
  if (args.length < min || args.length > max) {
    throw evalError(`Helper "${helper}" received an unsupported number of arguments.`, state.options);
  }
};

const callNodeArg = (
  helper: string,
  nodes: ReadonlyArray<ExpressionNode>,
  state: EvaluationState,
  index: number,
): ExpressionNode => {
  const node = nodes[index];
  if (node === undefined) {
    throw evalError(`Helper "${helper}" received an unsupported number of arguments.`, state.options);
  }
  return node;
};

const requireResolved = (value: ResolvedValue, state: EvaluationState): unknown => {
  if (isUnavailable(value, state)) throw missingError(value, state);
  rejectUnsafeValue(value, state);
  return value;
};

const rejectUnsafeValue = (value: unknown, state: EvaluationState): void => {
  if (typeof value === "function" || typeof value === "symbol") {
    throw evalError(
      "Expression traversal encountered a value that is not allowed in the sandbox.",
      state.options,
    );
  }
};

const ensureAllowedKey = (key: string, state: EvaluationState): void => {
  if (BLOCKED_KEYS.has(key)) {
    throw evalError("Expression path segment is not allowed in the sandbox.", state.options);
  }
};

const readOwnEnumerable = (target: unknown, key: string, state: EvaluationState): ResolvedValue => {
  ensureAllowedKey(key, state);
  if (isUnavailable(target, state)) return MISSING;
  rejectUnsafeValue(target, state);

  if (Array.isArray(target) && /^\d+$/.test(key)) {
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= target.length) return MISSING;
    const value = target[index];
    rejectUnsafeValue(value, state);
    return value;
  }

  if (!isRecordLike(target)) {
    throw evalError(
      "Expression path access attempted to read a property from a non-object value.",
      state.options,
    );
  }

  if (!Object.prototype.propertyIsEnumerable.call(target, key)) return MISSING;
  const value = target[key];
  rejectUnsafeValue(value, state);
  return value;
};

const readIndex = (target: unknown, index: number, state: EvaluationState): ResolvedValue => {
  if (!Number.isInteger(index) || index < 0) {
    throw evalError("Expression path index must be a non-negative integer.", state.options);
  }

  if (isUnavailable(target, state)) return MISSING;
  rejectUnsafeValue(target, state);

  if (Array.isArray(target)) {
    if (index >= target.length) return MISSING;
    const value = target[index];
    rejectUnsafeValue(value, state);
    return value;
  }

  return readOwnEnumerable(target, String(index), state);
};

const readDynamicSegment = (target: unknown, segment: PathSegment, state: EvaluationState): ResolvedValue => {
  if (segment.type === "prop") return readOwnEnumerable(target, segment.name, state);
  if (segment.type === "key") return readOwnEnumerable(target, segment.key, state);
  if (segment.type === "index") return readIndex(target, segment.index, state);

  const key = requireResolved(resolveNode(segment.expr, state), state);
  if (typeof key === "number") return readIndex(target, key, state);
  if (typeof key === "string") return readOwnEnumerable(target, key, state);
  throw evalError("Dynamic path segment must resolve to a string or number.", state.options);
};

const resolveSegments = (
  target: ResolvedValue,
  segments: ReadonlyArray<PathSegment>,
  state: EvaluationState,
  environmentRoot = false,
): ResolvedValue => {
  const read = missingRead(target, state);
  let current = read === undefined ? target : read.value;
  let atEnvironmentRoot = environmentRoot;
  for (const segment of segments) {
    if (current === MISSING) return MISSING;
    if (!atEnvironmentRoot && isEnvironmentBinding(current))
      throw bindingExpressionError("Member and index access cannot consume a binding.", state.options);
    current = readDynamicSegment(current, segment, state);
    atEnvironmentRoot = false;
  }
  return current;
};

const trackMissingRead = (
  value: ResolvedValue,
  node: ExpressionNode,
  state: EvaluationState,
): ResolvedValue => {
  if (value !== MISSING && value !== undefined) return value;
  const flatten = (subject: ExpressionNode): PathExpressionNode | undefined => {
    if (subject.kind === "Path") return subject;
    if (subject.kind !== "Access") return undefined;
    const target = flatten(subject.target);
    return target === undefined
      ? undefined
      : { ...target, segments: [...target.segments, ...subject.segments] };
  };
  const path = flatten(node);
  if (path === undefined) return value;
  // Keep the original sentinel or undefined for traversal; consumed missing reads use the authored path.
  const token = Symbol();
  state.missingReads.set(token, { value, path });
  return token;
};

const resolvePath = (node: PathExpressionNode, state: EvaluationState): ResolvedValue => {
  const head = readOwnEnumerable(state.context, node.head, state);
  // One secret-backed value elsewhere in the plan an event carries must not refuse every read.
  const selectedOnly = node.head === "env" || node.head === "event";
  if (
    !selectedOnly &&
    node.head !== "service" &&
    node.head !== "services" &&
    node.head !== "secrets" &&
    containsReservedBinding(head)
  )
    throw bindingExpressionError(
      "Untrusted expression scopes cannot supply reserved binding tags.",
      state.options,
    );
  const resolved = resolveSegments(head, node.segments, state, node.head === "env");
  // Environment values are strings; inspect only the selected member rather
  // than enumerating the dependency-recording environment proxy.
  if (selectedOnly && containsReservedBinding(resolved))
    throw node.head === "event"
      ? bindingExpressionError(
          "This expression reads a secret, or an object that holds one, from the event.",
          state.options,
          "Read one plain value, such as event.app.id. For a secret-backed credential, use {{ services.<name>.creds.password }} in the step's command.",
        )
      : bindingExpressionError(
          "Untrusted expression scopes cannot supply reserved binding tags.",
          state.options,
        );
  return trackMissingRead(resolved, node, state);
};

const resolveObjectLiteral = (
  node: Extract<ExpressionNode, { readonly kind: "ObjectLiteral" }>,
  state: EvaluationState,
): Record<string, unknown> => {
  const output: Record<string, unknown> = {};
  for (const entry of node.entries) {
    ensureAllowedKey(entry.key, state);
    output[entry.key] = requireResolved(resolveNode(entry.value, state), state);
  }
  if (containsReservedBinding(output))
    throw bindingExpressionError("Object literals cannot construct reserved binding tags.", state.options);
  return output;
};

const resolveNode = (node: ExpressionNode, state: EvaluationState): ResolvedValue => {
  if (state.budget === undefined) return resolveNodeValue(node, state);
  countSteps(state);
  state.budget.depth += 1;
  try {
    checkBudget("maxDepth", state.budget.depth, state);
    if (node.kind === "ArrayLiteral") checkBudget("maxCollectionSize", node.elements.length, state);
    const value = resolveNodeValue(node, state);
    return node.kind === "Call" || node.kind === "ArrayLiteral" || node.kind === "ObjectLiteral"
      ? checkCollections(value, state)
      : value;
  } finally {
    state.budget.depth -= 1;
  }
};

const resolveNodeValue = (node: ExpressionNode, state: EvaluationState): ResolvedValue => {
  switch (node.kind) {
    case "Literal":
      return node.value;
    case "ArrayLiteral":
      return node.elements.map((element) => requireResolved(resolveNode(element, state), state));
    case "ObjectLiteral":
      return resolveObjectLiteral(node, state);
    case "Path":
      return resolvePath(node, state);
    case "Access": {
      const target = resolveNode(node.target, state);
      const value = trackMissingRead(resolveSegments(target, node.segments, state), node, state);
      // A computed target that was already missing is the value to name, not the member after it.
      return value === MISSING && missingRead(target, state) !== undefined ? target : value;
    }
    case "Call":
      return evaluateCall(node.callee, node.args, state);
    case "Conditional": {
      const test = requireResolved(resolveNode(node.test, state), state);
      if (containsReservedBinding(test))
        throw bindingExpressionError("Conditional tests cannot consume bindings.", state.options);
      return resolveNode(isTruthy(test) ? node.consequent : node.alternate, state);
    }
  }
};

const evaluateCall = (
  callee: string,
  nodes: ReadonlyArray<ExpressionNode>,
  state: EvaluationState,
): ResolvedValue => {
  const argumentsHaveBindings = (args: readonly unknown[]): void => {
    if (args.some(containsReservedBinding))
      throw bindingExpressionError(`Helper "${callee}" cannot consume a binding.`, state.options);
  };
  const overrides = state.options.helperOverrides;
  const override = overrides?.[callee];
  if (override !== undefined && overrides !== undefined && Object.hasOwn(overrides, callee)) {
    const args = nodes.map((node) => requireResolved(resolveNode(node, state), state));
    argumentsHaveBindings(args);
    const result = override(args, state.options);
    if (containsReservedBinding(result))
      throw bindingExpressionError("Helper results cannot construct reserved binding tags.", state.options);
    return result;
  }
  if (callee === "fs" || callee.startsWith("fs.")) {
    throw forbiddenError(callee, state.options);
  }
  if (FORBIDDEN_HELPERS.has(callee)) {
    throw forbiddenError(callee, state.options);
  }
  if (UNSUPPORTED_DECODERS.has(callee)) {
    throw unsupportedDecoderError(callee, state.options);
  }

  const helper = HELPERS[callee];
  if (helper === undefined) {
    throw evalError(`Unknown expression helper "${callee}".`, state.options);
  }

  if (callee === "default") {
    assertArgCount("default", nodes, state, 2);
    const value = resolveNode(callNodeArg("default", nodes, state, 0), state);
    argumentsHaveBindings([value]);
    const result = isUnavailable(value, state)
      ? requireResolved(resolveNode(callNodeArg("default", nodes, state, 1), state), state)
      : value;
    argumentsHaveBindings([result]);
    return result;
  }

  if (callee === "and") {
    assertArgCount("and", nodes, state, 2);
    const left = requireResolved(resolveNode(callNodeArg("and", nodes, state, 0), state), state);
    argumentsHaveBindings([left]);
    const result = isTruthy(left) ? resolveNode(callNodeArg("and", nodes, state, 1), state) : left;
    argumentsHaveBindings([result]);
    return result;
  }

  if (callee === "or") {
    assertArgCount("or", nodes, state, 2);
    const left = requireResolved(resolveNode(callNodeArg("or", nodes, state, 0), state), state);
    argumentsHaveBindings([left]);
    const result = isTruthy(left) ? left : resolveNode(callNodeArg("or", nodes, state, 1), state);
    argumentsHaveBindings([result]);
    return result;
  }

  const args = nodes.map((node) => resolveNode(node, state));
  if (callee !== "concat" && callee !== "url.encodeComponent") argumentsHaveBindings(args);
  const result = helper(args, state, nodes);
  if (callee !== "concat" && callee !== "url.encodeComponent" && containsReservedBinding(result))
    throw bindingExpressionError("Helper results cannot construct reserved binding tags.", state.options);
  return result;
};

// Only an authored helper name is safe to quote in a diagnostic.
interface HelperTarget {
  readonly name: string;
  readonly diagnostic: string;
}

const helperTarget = (name: string, node: ExpressionNode | undefined): HelperTarget => ({
  name,
  diagnostic: node?.kind === "Literal" ? name : "<computed>",
});

const callHelperByName = (
  target: HelperTarget,
  args: ReadonlyArray<ResolvedValue>,
  state: EvaluationState,
): ResolvedValue => {
  const value = callHelperValue(target, args, state);
  return state.budget === undefined ? value : checkCollections(value, state);
};

const callHelperValue = (
  { name: helperName, diagnostic }: HelperTarget,
  args: ReadonlyArray<ResolvedValue>,
  state: EvaluationState,
): ResolvedValue => {
  if (args.some(containsReservedBinding))
    throw bindingExpressionError(`Helper "${diagnostic}" cannot consume a binding.`, state.options);
  const overrides = state.options.helperOverrides;
  const override = overrides?.[helperName];
  if (override !== undefined && overrides !== undefined && Object.hasOwn(overrides, helperName)) {
    return override(
      args.map((arg) => requireResolved(arg, state)),
      state.options,
    );
  }
  if (helperName === "fs" || helperName.startsWith("fs.") || FORBIDDEN_HELPERS.has(helperName)) {
    throw forbiddenError(diagnostic, state.options);
  }
  if (UNSUPPORTED_DECODERS.has(helperName)) {
    throw unsupportedDecoderError(diagnostic, state.options);
  }
  const helper = HELPERS[helperName];
  if (helper === undefined) {
    throw evalError(`Unknown expression helper "${diagnostic}".`, state.options);
  }
  const result = helper(args, state);
  if (containsReservedBinding(result))
    throw bindingExpressionError("Helper results cannot construct reserved binding tags.", state.options);
  return result;
};

const isTruthy = (value: unknown): boolean => Boolean(value);

const asString = (helper: string, value: ResolvedValue, state: EvaluationState): string => {
  const resolved = requireResolved(value, state);
  if (typeof resolved !== "string") {
    throw evalError(`Helper "${helper}" expected a string value.`, state.options);
  }
  return resolved;
};

const asNumber = (helper: string, value: ResolvedValue, state: EvaluationState): number => {
  const resolved = requireResolved(value, state);
  if (typeof resolved !== "number" || Number.isNaN(resolved)) {
    throw evalError(`Helper "${helper}" expected a number value.`, state.options);
  }
  return resolved;
};

const asInteger = (helper: string, value: ResolvedValue, state: EvaluationState): number => {
  const number = asNumber(helper, value, state);
  if (!Number.isInteger(number)) {
    throw evalError(`Helper "${helper}" expected an integer value.`, state.options);
  }
  return number;
};

const asArray = (helper: string, value: ResolvedValue, state: EvaluationState): ReadonlyArray<unknown> => {
  const resolved = requireResolved(value, state);
  if (!Array.isArray(resolved)) {
    throw evalError(`Helper "${helper}" expected an array value.`, state.options);
  }
  return resolved;
};

const asObject = (helper: string, value: ResolvedValue, state: EvaluationState): Record<string, unknown> => {
  const resolved = requireResolved(value, state);
  if (!isRecordLike(resolved) || Array.isArray(resolved)) {
    throw evalError(`Helper "${helper}" expected an object value.`, state.options);
  }
  return resolved;
};

const optionalString = (value: ResolvedValue, state: EvaluationState, helper: string): string | undefined => {
  if (isUnavailable(value, state)) return undefined;
  return asString(helper, value, state);
};

const getPathParseError = (state: EvaluationState): LandofileExpressionEvalError =>
  evalError('Helper "get" received an invalid path.', state.options);

const readQuotedGetPathKey = (
  path: string,
  state: EvaluationState,
  start: number,
): { readonly key: string; readonly next: number } => {
  const quote = path[start];
  if (quote !== '"' && quote !== "'") throw getPathParseError(state);

  let key = "";
  let index = start + 1;
  while (index < path.length) {
    const char = path[index];
    if (char === "\\") {
      const next = path[index + 1];
      if (next === undefined) throw getPathParseError(state);
      key += next;
      index += 2;
      continue;
    }
    if (char === quote) return { key, next: index + 1 };
    key += char;
    index += 1;
  }

  throw getPathParseError(state);
};

const parseGetPathBracket = (
  path: string,
  state: EvaluationState,
  start: number,
): { readonly segment: PathSegment; readonly next: number } => {
  const first = path[start + 1];
  if (first === '"' || first === "'") {
    const { key, next } = readQuotedGetPathKey(path, state, start + 1);
    if (path[next] !== "]") throw getPathParseError(state);
    return { segment: { type: "key", key }, next: next + 1 };
  }

  const close = path.indexOf("]", start + 1);
  if (close === -1) throw getPathParseError(state);
  const rawIndex = path.slice(start + 1, close);
  if (!/^\d+$/.test(rawIndex)) throw getPathParseError(state);
  return { segment: { type: "index", index: Number(rawIndex) }, next: close + 1 };
};

const parseGetPathString = (path: string, state: EvaluationState): ReadonlyArray<PathSegment> => {
  const segments: PathSegment[] = [];
  let current = "";
  let index = 0;

  const pushCurrent = (): void => {
    if (current === "") throw getPathParseError(state);
    segments.push({ type: "prop", name: current });
    current = "";
  };

  while (index < path.length) {
    const char = path[index];
    if (char === ".") {
      pushCurrent();
      index += 1;
      continue;
    }
    if (char === "[") {
      if (current !== "") pushCurrent();
      const bracket = parseGetPathBracket(path, state, index);
      segments.push(bracket.segment);
      index = bracket.next;
      continue;
    }
    if (char === "]") throw getPathParseError(state);
    current += char;
    index += 1;
  }

  if (current !== "") pushCurrent();
  if (segments.length === 0) throw getPathParseError(state);
  return segments;
};

const getPathSegmentFromValue = (value: unknown, state: EvaluationState): PathSegment => {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0) throw getPathParseError(state);
    return { type: "index", index: value };
  }
  if (typeof value === "string") return { type: "key", key: value };
  throw getPathParseError(state);
};

const getPathSegments = (value: unknown, state: EvaluationState): ReadonlyArray<PathSegment> => {
  if (typeof value === "number") return [getPathSegmentFromValue(value, state)];
  if (typeof value === "string") return parseGetPathString(value, state);
  if (Array.isArray(value))
    return value.map((segment) => {
      if (state.budget !== undefined) countSteps(state);
      return getPathSegmentFromValue(segment, state);
    });
  throw getPathParseError(state);
};

const safeObjectEntries = (
  _helper: string,
  value: Record<string, unknown>,
  state: EvaluationState,
): ReadonlyArray<readonly [string, unknown]> =>
  Object.keys(value).map((key) => {
    if (state.budget !== undefined) countSteps(state);
    ensureAllowedKey(key, state);
    const entryValue = value[key];
    rejectUnsafeValue(entryValue, state);
    return [key, entryValue] as const;
  });

const deepEqual = (left: unknown, right: unknown, state: EvaluationState): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((value, index) => {
        if (state.budget !== undefined) countSteps(state);
        return deepEqual(value, right[index], state);
      })
    );
  }
  if (isRecordLike(left) && isRecordLike(right) && !Array.isArray(left) && !Array.isArray(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => {
        if (state.budget !== undefined) countSteps(state);
        return (
          Object.prototype.propertyIsEnumerable.call(right, key) && deepEqual(left[key], right[key], state)
        );
      })
    );
  }
  return false;
};

const compareValues = (
  helper: string,
  left: ResolvedValue,
  right: ResolvedValue,
  state: EvaluationState,
): number => {
  const resolvedLeft = requireResolved(left, state);
  const resolvedRight = requireResolved(right, state);

  if (typeof resolvedLeft === "number" && typeof resolvedRight === "number") {
    return Math.sign(resolvedLeft - resolvedRight);
  }
  if (typeof resolvedLeft === "string" && typeof resolvedRight === "string") {
    return resolvedLeft < resolvedRight ? -1 : resolvedLeft > resolvedRight ? 1 : 0;
  }
  throw evalError(`Helper "${helper}" expected comparable string or number values.`, state.options);
};

const stringifyForTemplate = (value: ResolvedValue, state: EvaluationState): string => {
  const resolved = requireResolved(value, state);
  if (containsReservedBinding(resolved))
    throw bindingExpressionError(
      "Structured bindings cannot be implicitly serialized into text.",
      state.options,
    );
  if (resolved === null) return "";
  if (typeof resolved === "string") return resolved;
  if (typeof resolved === "number") return numberText(resolved);
  if (typeof resolved === "boolean" || typeof resolved === "bigint") return String(resolved);

  try {
    const encoded = JSON.stringify(resolved);
    return encoded === undefined ? "" : encoded;
  } catch {
    throw evalError("Expression value could not be rendered as a string.", state.options);
  }
};

const encodeJson = (value: unknown, state: EvaluationState): string => {
  try {
    return JSON.stringify(value);
  } catch {
    throw evalError("Value could not be encoded as JSON.", state.options);
  }
};

const parseJson = (source: string, state: EvaluationState): unknown => {
  try {
    return JSON.parse(source) as unknown;
  } catch {
    throw evalError("Value could not be decoded as JSON.", state.options);
  }
};

const base64Encode = (source: string): string => {
  const bytes = new TextEncoder().encode(source);
  let output = "";

  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1] ?? 0;
    const third = bytes[index + 2] ?? 0;
    const triple = (first << 16) | (second << 8) | third;

    output += BASE64_ALPHABET[(triple >> 18) & 63] ?? "";
    output += BASE64_ALPHABET[(triple >> 12) & 63] ?? "";
    output += index + 1 < bytes.length ? (BASE64_ALPHABET[(triple >> 6) & 63] ?? "") : "=";
    output += index + 2 < bytes.length ? (BASE64_ALPHABET[triple & 63] ?? "") : "=";
  }

  return output;
};

const base64Decode = (source: string, state: EvaluationState): string => {
  const normalized = source.trim();
  if (normalized.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(normalized)) {
    throw evalError("Value could not be decoded as base64.", state.options);
  }

  const bytes: number[] = [];
  for (let index = 0; index < normalized.length; index += 4) {
    const chars = normalized.slice(index, index + 4);
    const values = [...chars].map((char) => (char === "=" ? 0 : BASE64_LOOKUP.get(char)));
    if (values.some((value) => value === undefined)) {
      throw evalError("Value could not be decoded as base64.", state.options);
    }

    const triple =
      ((values[0] ?? 0) << 18) | ((values[1] ?? 0) << 12) | ((values[2] ?? 0) << 6) | (values[3] ?? 0);
    bytes.push((triple >> 16) & 255);
    if (chars[2] !== "=") bytes.push((triple >> 8) & 255);
    if (chars[3] !== "=") bytes.push(triple & 255);
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    throw evalError("Value could not be decoded as base64.", state.options);
  }
};

const shellQuoteValue = (value: string): string => {
  if (value === "") return "''";
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
};

const normalizePath = (path: string): string => {
  const absolute = path.startsWith("/");
  const parts: string[] = [];

  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!absolute) {
        parts.push("..");
      }
      continue;
    }
    parts.push(part);
  }

  const joined = parts.join("/");
  if (absolute) return joined === "" ? "/" : `/${joined}`;
  return joined === "" ? "." : joined;
};

const pathJoin = (parts: ReadonlyArray<string>): string =>
  normalizePath(parts.filter((part) => part !== "").join("/"));

const pathDirname = (path: string): string => {
  const normalized = normalizePath(path);
  if (normalized === "/" || normalized === ".") return normalized;
  const withoutTrailing =
    normalized.endsWith("/") && normalized !== "/" ? normalized.slice(0, -1) : normalized;
  const slash = withoutTrailing.lastIndexOf("/");
  if (slash === -1) return ".";
  if (slash === 0) return "/";
  return withoutTrailing.slice(0, slash);
};

const pathBasename = (path: string): string => {
  const normalized = normalizePath(path);
  if (normalized === "/") return "/";
  const withoutTrailing =
    normalized.endsWith("/") && normalized !== "/" ? normalized.slice(0, -1) : normalized;
  const slash = withoutTrailing.lastIndexOf("/");
  return slash === -1 ? withoutTrailing : withoutTrailing.slice(slash + 1);
};

const pathExtname = (path: string): string => {
  const base = pathBasename(path);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot);
};

const pathResolve = (parts: ReadonlyArray<string>): string => {
  let absolute = false;
  const selected: string[] = [];

  for (const part of parts) {
    if (part.startsWith("/")) {
      absolute = true;
      selected.length = 0;
    }
    selected.push(part);
  }

  const normalized = normalizePath(selected.join("/"));
  return absolute && !normalized.startsWith("/") ? `/${normalized}` : normalized;
};

const pathRelative = (from: string, to: string): string => {
  const fromNormalized = normalizePath(from);
  const toNormalized = normalizePath(to);
  const fromAbsolute = fromNormalized.startsWith("/");
  const toAbsolute = toNormalized.startsWith("/");
  if (fromAbsolute !== toAbsolute) return toNormalized;

  const fromParts = fromNormalized.replace(/^\//, "").split("/").filter(Boolean);
  const toParts = toNormalized.replace(/^\//, "").split("/").filter(Boolean);
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
    common += 1;
  }
  const relative = [...Array(fromParts.length - common).fill(".."), ...toParts.slice(common)].join("/");
  return relative === "" ? "." : relative;
};

const buildUrl = (value: Record<string, unknown>, state: EvaluationState): string => {
  const href = value.href;
  if (typeof href === "string") return href;

  const protocol = typeof value.protocol === "string" ? value.protocol.replace(/:$/, "") : undefined;
  const hostname = typeof value.hostname === "string" ? value.hostname : undefined;
  const host = typeof value.host === "string" ? value.host : undefined;
  const port =
    typeof value.port === "number"
      ? numberText(value.port)
      : typeof value.port === "string"
        ? value.port
        : undefined;
  const pathname = typeof value.pathname === "string" ? value.pathname : "";
  const hash = typeof value.hash === "string" ? value.hash : "";
  let search = typeof value.search === "string" ? value.search : "";

  if (isRecordLike(value.query)) {
    const params = new URLSearchParams();
    for (const [key, queryValue] of safeObjectEntries("url.build", value.query, state)) {
      if (
        typeof queryValue === "string" ||
        typeof queryValue === "number" ||
        typeof queryValue === "boolean"
      ) {
        params.set(key, typeof queryValue === "number" ? numberText(queryValue) : String(queryValue));
      }
    }
    const encoded = params.toString();
    if (encoded !== "") search = `?${encoded}`;
  }

  const authority =
    host ?? (hostname === undefined ? undefined : `${hostname}${port === undefined ? "" : `:${port}`}`);
  if (protocol !== undefined && authority !== undefined) {
    return `${protocol}://${authority}${pathname}${search}${hash}`;
  }
  if (authority !== undefined) return `//${authority}${pathname}${search}${hash}`;
  return `${pathname}${search}${hash}`;
};

const parseUrl = (source: string, state: EvaluationState): Record<string, unknown> => {
  try {
    const url = new URL(source);
    const query = Object.fromEntries(url.searchParams.entries());
    return {
      href: url.href,
      protocol: url.protocol,
      username: url.username,
      password: url.password,
      host: url.host,
      hostname: url.hostname,
      port: url.port,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
      origin: url.origin,
      query,
    };
  } catch {
    throw evalError("Value could not be parsed as an absolute URL.", state.options);
  }
};

const parseSemver = (source: string, state: EvaluationState): SemverVersion => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(source.trim());
  if (match === null) {
    throw evalError("Semver helper expected a version in x.y.z form.", state.options);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
};

const compareSemverVersions = (left: SemverVersion, right: SemverVersion): number => {
  if (left.major !== right.major) return Math.sign(left.major - right.major);
  if (left.minor !== right.minor) return Math.sign(left.minor - right.minor);
  return Math.sign(left.patch - right.patch);
};

const satisfiesComparator = (version: SemverVersion, comparator: string, state: EvaluationState): boolean => {
  const match = /^(>=|<=|>|<|=)?\s*(v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(comparator);
  if (match === null) {
    throw evalError("Semver range form is not supported by the sandboxed evaluator.", state.options);
  }
  const operator = match[1] ?? "=";
  const other = parseSemver(match[2] ?? "", state);
  const comparison = compareSemverVersions(version, other);
  if (operator === ">=") return comparison >= 0;
  if (operator === "<=") return comparison <= 0;
  if (operator === ">") return comparison > 0;
  if (operator === "<") return comparison < 0;
  return comparison === 0;
};

const satisfiesCaret = (version: SemverVersion, range: SemverVersion): boolean => {
  const upper =
    range.major > 0
      ? { major: range.major + 1, minor: 0, patch: 0 }
      : range.minor > 0
        ? { major: 0, minor: range.minor + 1, patch: 0 }
        : { major: 0, minor: 0, patch: range.patch + 1 };
  return compareSemverVersions(version, range) >= 0 && compareSemverVersions(version, upper) < 0;
};

const satisfiesTilde = (version: SemverVersion, range: SemverVersion): boolean => {
  const upper = { major: range.major, minor: range.minor + 1, patch: 0 };
  return compareSemverVersions(version, range) >= 0 && compareSemverVersions(version, upper) < 0;
};

const semverSatisfies = (versionSource: string, rangeSource: string, state: EvaluationState): boolean => {
  const version = parseSemver(versionSource, state);
  const range = rangeSource.trim();
  if (range.includes("||") || range.includes(" - ")) {
    throw evalError("Semver range form is not supported by the sandboxed evaluator.", state.options);
  }
  if (range.startsWith("^")) return satisfiesCaret(version, parseSemver(range.slice(1), state));
  if (range.startsWith("~")) return satisfiesTilde(version, parseSemver(range.slice(1), state));

  const comparators = range.split(/\s+/).filter(Boolean);
  if (comparators.length === 0) {
    throw evalError("Semver range must not be empty.", state.options);
  }
  return comparators.every((comparator) => {
    if (state.budget !== undefined) countSteps(state);
    return satisfiesComparator(version, comparator, state);
  });
};

const HELPERS: Record<string, Helper> = {
  concat: (args, state) =>
    concatenateEnvironmentValues(
      args.map((value) => (isEnvironmentBinding(value) ? value : asString("concat", value, state))),
    ),
  "url.encodeComponent": (args, state) => {
    assertArgCount("url.encodeComponent", args, state, 1);
    try {
      return encodeEnvironmentComponent(
        isEnvironmentBinding(args[0]) ? args[0] : asString("url.encodeComponent", args[0], state),
      );
    } catch (cause) {
      if (cause instanceof ConfigExpressionError) throw bindingExpressionError(cause.message, state.options);
      throw cause;
    }
  },
  default: (args, state) => {
    assertArgCount("default", args, state, 2);
    return isUnavailable(args[0], state) ? requireResolved(args[1], state) : args[0];
  },
  required: (args, state, nodes) => {
    assertArgCount("required", args, state, 1, 2);
    const value = args[0];
    const unavailable = isUnavailable(value, state);
    if (unavailable || value === null || value === "") {
      // Computed text can contain plain secrets from a caller-supplied context.
      if (args.length === 2) {
        const message = asString("required", args[1], state);
        if (nodes?.[1]?.kind === "Literal") throw evalError(message, state.options);
      }
      if (unavailable) throw missingError(value, state);
      throw evalError("Required expression value is missing.", state.options);
    }
    return requireResolved(value, state);
  },
  eq: (args, state) => {
    assertArgCount("eq", args, state, 2);
    return deepEqual(requireResolved(args[0], state), requireResolved(args[1], state), state);
  },
  ne: (args, state) => {
    assertArgCount("ne", args, state, 2);
    return !deepEqual(requireResolved(args[0], state), requireResolved(args[1], state), state);
  },
  lt: (args, state) => {
    assertArgCount("lt", args, state, 2);
    return compareValues("lt", args[0], args[1], state) < 0;
  },
  gt: (args, state) => {
    assertArgCount("gt", args, state, 2);
    return compareValues("gt", args[0], args[1], state) > 0;
  },
  le: (args, state) => {
    assertArgCount("le", args, state, 2);
    return compareValues("le", args[0], args[1], state) <= 0;
  },
  ge: (args, state) => {
    assertArgCount("ge", args, state, 2);
    return compareValues("ge", args[0], args[1], state) >= 0;
  },
  and: (args, state) => {
    assertArgCount("and", args, state, 2);
    return isTruthy(requireResolved(args[0], state)) && isTruthy(requireResolved(args[1], state));
  },
  or: (args, state) => {
    assertArgCount("or", args, state, 2);
    return isTruthy(requireResolved(args[0], state)) || isTruthy(requireResolved(args[1], state));
  },
  not: (args, state) => {
    assertArgCount("not", args, state, 1);
    return !isTruthy(requireResolved(args[0], state));
  },
  contains: (args, state) => {
    assertArgCount("contains", args, state, 2);
    const haystack = requireResolved(args[0], state);
    const needle = requireResolved(args[1], state);
    if (typeof haystack === "string" && typeof needle === "string") return haystack.includes(needle);
    if (Array.isArray(haystack))
      return haystack.some((value) => {
        if (state.budget !== undefined) countSteps(state);
        return deepEqual(value, needle, state);
      });
    if (isRecordLike(haystack) && typeof needle === "string")
      return Object.prototype.propertyIsEnumerable.call(haystack, needle);
    throw evalError('Helper "contains" expected a string, array, or object collection.', state.options);
  },
  startsWith: (args, state) => {
    assertArgCount("startsWith", args, state, 2);
    return asString("startsWith", args[0], state).startsWith(asString("startsWith", args[1], state));
  },
  endsWith: (args, state) => {
    assertArgCount("endsWith", args, state, 2);
    return asString("endsWith", args[0], state).endsWith(asString("endsWith", args[1], state));
  },
  lower: (args, state) => {
    assertArgCount("lower", args, state, 1);
    return asString("lower", args[0], state).toLowerCase();
  },
  number: (args, state) => {
    assertArgCount("number", args, state, 1);
    const value = requireResolved(args[0], state);
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value !== "string") return null;
    const text = value.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
    const converted = Number(text);
    return Number.isFinite(converted) ? converted : null;
  },
  boolean: (args, state) => {
    assertArgCount("boolean", args, state, 1);
    const value = requireResolved(args[0], state);
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value === 1 ? true : value === 0 ? false : null;
    if (typeof value !== "string") return null;
    const text = value.trim().toLowerCase();
    if (["true", "yes", "on", "1"].includes(text)) return true;
    if (["false", "no", "off", "0"].includes(text)) return false;
    return null;
  },
  upper: (args, state) => {
    assertArgCount("upper", args, state, 1);
    return asString("upper", args[0], state).toUpperCase();
  },
  trim: (args, state) => {
    assertArgCount("trim", args, state, 1);
    return asString("trim", args[0], state).trim();
  },
  split: (args, state) => {
    assertArgCount("split", args, state, 2, 3);
    const limit = args.length === 3 ? asInteger("split", args[2], state) : undefined;
    const output = asString("split", args[0], state).split(asString("split", args[1], state), limit);
    if (state.budget !== undefined) countSteps(state, output.length);
    return output;
  },
  join: (args, state) => {
    assertArgCount("join", args, state, 2);
    return asArray("join", args[0], state)
      .map((value) => {
        if (state.budget !== undefined) countSteps(state);
        return stringifyForTemplate(value, state);
      })
      .join(asString("join", args[1], state));
  },
  replace: (args, state) => {
    assertArgCount("replace", args, state, 3);
    return asString("replace", args[0], state).replaceAll(
      asString("replace", args[1], state),
      asString("replace", args[2], state),
    );
  },
  regexMatch: (args, state) => {
    assertArgCount("regexMatch", args, state, 2, 3);
    try {
      const match = new RegExp(
        asString("regexMatch", args[1], state),
        optionalString(args[2], state, "regexMatch"),
      ).exec(asString("regexMatch", args[0], state));
      return match === null
        ? null
        : match.map((value) => {
            if (state.budget !== undefined) countSteps(state);
            return value ?? null;
          });
    } catch (cause) {
      if (isEvaluationError(cause)) throw cause;
      throw evalError('Helper "regexMatch" received an invalid regular expression.', state.options);
    }
  },
  length: (args, state) => {
    assertArgCount("length", args, state, 1);
    const value = requireResolved(args[0], state);
    if (typeof value === "string" || Array.isArray(value)) return value.length;
    if (isRecordLike(value)) return safeObjectEntries("length", value, state).length;
    throw evalError('Helper "length" expected a string, array, or object value.', state.options);
  },
  slice: (args, state) => {
    assertArgCount("slice", args, state, 2, 3);
    const value = requireResolved(args[0], state);
    const start = asInteger("slice", args[1], state);
    const end = args.length === 3 ? asInteger("slice", args[2], state) : undefined;
    if (typeof value === "string") return value.slice(start, end);
    if (Array.isArray(value)) {
      const output = value.slice(start, end);
      if (state.budget !== undefined) countSteps(state, output.length);
      return output;
    }
    throw evalError('Helper "slice" expected a string or array value.', state.options);
  },
  keys: (args, state) => {
    assertArgCount("keys", args, state, 1);
    return safeObjectEntries("keys", asObject("keys", args[0], state), state).map(([key]) => key);
  },
  values: (args, state) => {
    assertArgCount("values", args, state, 1);
    return safeObjectEntries("values", asObject("values", args[0], state), state).map(([, value]) => value);
  },
  entries: (args, state) => {
    assertArgCount("entries", args, state, 1);
    return safeObjectEntries("entries", asObject("entries", args[0], state), state).map(([key, value]) => [
      key,
      value,
    ]);
  },
  get: (args, state) => {
    assertArgCount("get", args, state, 2, 3);
    const fallback = args.length === 3 ? args[2] : null;
    if (isUnavailable(args[0], state)) return fallback;
    const key = requireResolved(args[1], state);
    const result = resolveSegments(args[0], getPathSegments(key, state), state);
    return result === MISSING ? fallback : result;
  },
  merge: (args, state) => {
    if (args.length < 2)
      throw evalError('Helper "merge" received an unsupported number of arguments.', state.options);
    const merged: Record<string, unknown> = {};
    for (const value of args) {
      for (const [key, entryValue] of safeObjectEntries("merge", asObject("merge", value, state), state)) {
        merged[key] = entryValue;
      }
    }
    return merged;
  },
  range: (args, state) => {
    assertArgCount("range", args, state, 1, 3);
    const start = args.length === 1 ? 0 : asInteger("range", args[0], state);
    const end = args.length === 1 ? asInteger("range", args[0], state) : asInteger("range", args[1], state);
    const step = args.length === 3 ? asInteger("range", args[2], state) : start <= end ? 1 : -1;
    if (step === 0) throw evalError('Helper "range" step must not be zero.', state.options);
    if (state.budget !== undefined) {
      const size = Math.max(0, Math.ceil((end - start) / step));
      checkBudget("maxCollectionSize", size, state);
      const output: number[] = [];
      for (let value = start; step > 0 ? value < end : value > end; value += step) {
        countSteps(state);
        checkBudget("maxCollectionSize", output.length + 1, state);
        output.push(value);
      }
      return output;
    }
    const output: number[] = [];
    if (step > 0) {
      for (let value = start; value < end; value += step) output.push(value);
    } else {
      for (let value = start; value > end; value += step) output.push(value);
    }
    return output;
  },
  map: (args, state, nodes) => {
    assertArgCount("map", args, state, 2);
    const values = asArray("map", args[0], state);
    const target = helperTarget(asString("map", args[1], state), nodes?.[1]);
    // Expressions have no lambda node, so map/filter accept a helper-name string.
    return values.map((value) => {
      if (state.budget !== undefined) countSteps(state);
      return requireResolved(callHelperByName(target, [value], state), state);
    });
  },
  filter: (args, state, nodes) => {
    assertArgCount("filter", args, state, 2);
    const values = asArray("filter", args[0], state);
    const target = helperTarget(asString("filter", args[1], state), nodes?.[1]);
    return values.filter((value) => {
      if (state.budget !== undefined) countSteps(state);
      return isTruthy(requireResolved(callHelperByName(target, [value], state), state));
    });
  },
  json: (args, state) => {
    assertArgCount("json", args, state, 1);
    return encodeJson(requireResolved(args[0], state), state);
  },
  fromJson: (args, state) => {
    assertArgCount("fromJson", args, state, 1);
    return parseJson(asString("fromJson", args[0], state), state);
  },
  b64encode: (args, state) => {
    assertArgCount("b64encode", args, state, 1);
    return base64Encode(asString("b64encode", args[0], state));
  },
  b64decode: (args, state) => {
    assertArgCount("b64decode", args, state, 1);
    return base64Decode(asString("b64decode", args[0], state), state);
  },
  shellQuote: (args, state) => {
    assertArgCount("shellQuote", args, state, 1);
    return shellQuoteValue(asString("shellQuote", args[0], state));
  },
  shellJoin: (args, state) => {
    assertArgCount("shellJoin", args, state, 1);
    return asArray("shellJoin", args[0], state)
      .map((value) => {
        if (state.budget !== undefined) countSteps(state);
        return shellQuoteValue(stringifyForTemplate(value, state));
      })
      .join(" ");
  },
  "path.join": (args, state) =>
    pathJoin(
      args.map((value) => {
        if (state.budget !== undefined) countSteps(state);
        return asString("path.join", value, state);
      }),
    ),
  "path.dirname": (args, state) => {
    assertArgCount("path.dirname", args, state, 1);
    return pathDirname(asString("path.dirname", args[0], state));
  },
  "path.basename": (args, state) => {
    assertArgCount("path.basename", args, state, 1);
    return pathBasename(asString("path.basename", args[0], state));
  },
  "path.extname": (args, state) => {
    assertArgCount("path.extname", args, state, 1);
    return pathExtname(asString("path.extname", args[0], state));
  },
  "path.relative": (args, state) => {
    assertArgCount("path.relative", args, state, 2);
    return pathRelative(asString("path.relative", args[0], state), asString("path.relative", args[1], state));
  },
  "path.resolve": (args, state) =>
    pathResolve(
      args.map((value) => {
        if (state.budget !== undefined) countSteps(state);
        return asString("path.resolve", value, state);
      }),
    ),
  "url.build": (args, state) => {
    assertArgCount("url.build", args, state, 1);
    return buildUrl(asObject("url.build", args[0], state), state);
  },
  "url.parse": (args, state) => {
    assertArgCount("url.parse", args, state, 1);
    return parseUrl(asString("url.parse", args[0], state), state);
  },
  "semver.satisfies": (args, state) => {
    assertArgCount("semver.satisfies", args, state, 2);
    return semverSatisfies(
      asString("semver.satisfies", args[0], state),
      asString("semver.satisfies", args[1], state),
      state,
    );
  },
  "semver.compare": (args, state) => {
    assertArgCount("semver.compare", args, state, 2);
    return compareSemverVersions(
      parseSemver(asString("semver.compare", args[0], state), state),
      parseSemver(asString("semver.compare", args[1], state), state),
    );
  },
};

const evaluateExpressionSync = (
  node: ExpressionNode,
  context: ExpressionContext,
  options: EvaluateExpressionOptions = {},
): unknown => {
  const state = evaluationState(context, options);
  return checkOutput(requireResolved(resolveNode(node, state), state), state);
};

const evaluateTemplateSync = (
  template: ExpressionTemplate,
  context: ExpressionContext,
  options: EvaluateExpressionOptions = {},
): unknown => {
  const state = evaluationState(context, options);
  const onlySegment = template.segments[0];
  if (template.whole && template.segments.length === 1 && onlySegment?.kind === "InterpolationSegment") {
    return checkOutput(requireResolved(resolveNode(onlySegment.expression, state), state), state);
  }

  let output: EnvironmentValue = "";
  let trimNextLiteral = false;
  for (const segment of template.segments) {
    if (segment.kind === "LiteralSegment") {
      const text = trimNextLiteral ? segment.text.replace(/^\s+/, "") : segment.text;
      output = concatenateEnvironmentValues([output, text]);
      trimNextLiteral = false;
      continue;
    }

    if (segment.kind === "InterpolationSegment") {
      trimNextLiteral = false;
      if (segment.trimLeft) {
        if (typeof output === "string") output = output.replace(/\s+$/, "");
        else if (output._tag === "BoundText" || output._tag === "RouteText") {
          const trim = <A>(input: readonly (string | A)[]): (string | A)[] => {
            const parts = [...input];
            const last = parts.at(-1);
            if (typeof last === "string") parts[parts.length - 1] = last.replace(/\s+$/, "");
            return parts;
          };
          output = normalizeEnvironmentValue(
            output._tag === "BoundText"
              ? { _tag: "BoundText", parts: trim(output.parts) }
              : { _tag: "RouteText", parts: trim(output.parts) },
          );
        }
      }
      const value = resolveNode(segment.expression, state);
      output = concatenateEnvironmentValues([
        output,
        isEnvironmentBinding(value) ? value : stringifyForTemplate(value, state),
      ]);
      if (segment.trimRight) trimNextLiteral = true;
      continue;
    }

    if (segment.kind === "ShellParamSegment") {
      trimNextLiteral = false;
      output = concatenateEnvironmentValues([output, renderShellParam(segment, state)]);
      continue;
    }

    if (segment.kind === "SecretRefSegment") {
      trimNextLiteral = false;
      output = concatenateEnvironmentValues([output, renderSecretRef(segment.name, state)]);
    }
  }
  return checkOutput(output, state);
};

/** The whole-file engine uses one counter even as lexical bindings change. */
export const makeWholeFileExpressionEvaluator = (
  limits: EvaluationBudget,
  filePath: string,
  helperOverrides?: EvaluateExpressionOptions["helperOverrides"],
) => {
  const budget: BudgetState = { limits, steps: 0, depth: 0 };
  const options: EvaluateExpressionOptions = { filePath, budget: limits, helperOverrides };
  return (
    node: ExpressionNode,
    context: ExpressionContext,
    mode: "text" | "condition" | "collection",
  ): Result.Result<unknown, LandofileExpressionEvaluationError> => {
    const state: EvaluationState = { context, options, budget, missingReads: new Map() };
    try {
      const value = requireResolved(resolveNode(node, state), state);
      if (mode === "text") return Result.succeed(checkOutput(stringifyForTemplate(value, state), state));
      if (containsReservedBinding(value))
        throw bindingExpressionError("Template blocks cannot consume bindings.", options);
      return Result.succeed(mode === "condition" ? isTruthy(value) : checkOutput(value, state));
    } catch (cause) {
      return Result.fail(wrapUnknownEvaluationError(options, cause));
    }
  };
};

const renderShellParam = (segment: ShellParamSegment, state: EvaluationState): string => {
  const value = readOwnEnumerable(state.context.env ?? {}, segment.name, state);
  const isSet = !isUnavailable(value, state);
  const stringValue = isSet ? asString("shell parameter", value, state) : "";

  if (segment.operator === "plain") return isSet ? stringValue : "";
  if (segment.operator === "default-empty")
    return !isSet || stringValue === "" ? (segment.word ?? "") : stringValue;
  if (segment.operator === "default-unset") return isSet ? stringValue : (segment.word ?? "");
  if (segment.operator === "alt") return isSet && stringValue !== "" ? (segment.word ?? "") : "";

  if (!isSet || stringValue === "") {
    throw evalError(`Required environment variable "${segment.name}" is missing or empty.`, state.options);
  }
  return stringValue;
};

const renderSecretRef = (name: string, state: EvaluationState): EnvironmentValue => {
  const value = readOwnEnumerable(state.context.secrets ?? {}, name, state);
  if (isUnavailable(value, state)) {
    throw evalError(`Secret "${name}" is not available in the expression context.`, state.options);
  }
  return isEnvironmentBinding(value) ? value : asString("secret", value, state);
};

/**
 * Helper names that are pure: deterministic, context-only, and free of host
 * reads. The forbidden host-IO helpers and the unsupported decoders are
 * deliberately absent, so a static caller can treat any other name as opaque.
 */
export const PURE_EXPRESSION_HELPER_NAMES: ReadonlySet<string> = new Set(Object.keys(HELPERS));

export const EXPRESSION_HELPER_NAMES: ReadonlySet<string> = new Set([
  ...Object.keys(HELPERS),
  ...FORBIDDEN_HELPERS,
  ...UNSUPPORTED_DECODERS,
]);

export const evaluateExpressionEither = (
  node: ExpressionNode,
  context: ExpressionContext,
  options: EvaluateExpressionOptions = {},
): Result.Result<unknown, LandofileExpressionEvaluationError> => {
  try {
    return Result.succeed(evaluateExpressionSync(node, context, options));
  } catch (cause) {
    return Result.fail(wrapUnknownEvaluationError(options, cause));
  }
};

export const evaluateExpression = (
  node: ExpressionNode,
  context: ExpressionContext,
  options: EvaluateExpressionOptions = {},
): Effect.Effect<unknown, LandofileExpressionEvaluationError> =>
  Effect.try({
    try: () => evaluateExpressionSync(node, context, options),
    catch: (cause) => wrapUnknownEvaluationError(options, cause),
  });

export const evaluateTemplateEither = (
  template: ExpressionTemplate,
  context: ExpressionContext,
  options: EvaluateExpressionOptions = {},
): Result.Result<unknown, LandofileExpressionEvaluationError> => {
  try {
    return Result.succeed(evaluateTemplateSync(template, context, options));
  } catch (cause) {
    return Result.fail(wrapUnknownEvaluationError(options, cause));
  }
};

export const evaluateTemplate = (
  template: ExpressionTemplate,
  context: ExpressionContext,
  options: EvaluateExpressionOptions = {},
): Effect.Effect<unknown, LandofileExpressionEvaluationError> =>
  Effect.try({
    try: () => evaluateTemplateSync(template, context, options),
    catch: (cause) => wrapUnknownEvaluationError(options, cause),
  });
