import { COLOR_MODES, LOG_LEVELS, RENDERER_MODES } from "@lando/sdk/schema";
import { REDACTED, isSecretFieldName } from "@lando/sdk/secrets";
import { RESULT_FORMATS } from "./format-flags";
import type { CliOutputSelection } from "./invocation-selections";

export interface SafeInvocationFlagSpec {
  readonly type?: string;
  readonly valueType?: "string" | "integer";
  readonly options?: ReadonlyArray<string>;
  readonly choices?: ReadonlyArray<string>;
  readonly multiple?: boolean;
  readonly sensitive?: boolean;
}

const DISPATCHER_SAFE_FLAGS: Readonly<Record<string, SafeInvocationFlagSpec>> = {
  format: { type: "option", options: RESULT_FORMATS },
  json: { type: "boolean" },
  renderer: { type: "option", options: RENDERER_MODES },
  color: { type: "option", options: COLOR_MODES },
  "log-level": { type: "option", options: LOG_LEVELS },
  logLevel: { type: "option", options: LOG_LEVELS },
  verbose: { type: "boolean" },
  debug: { type: "boolean" },
  trace: { type: "boolean" },
  "no-deprecation-warnings": { type: "boolean" },
  "trust-project": { type: "boolean" },
};

const isFlag = (value: string): boolean => /^--?[a-z]/i.test(value);

const summarizeValue = (value: unknown): unknown => {
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) return `${REDACTED} (${value.length} values)`;
  return REDACTED;
};

const maskFlagValue = (value: unknown): unknown =>
  Array.isArray(value) ? `${REDACTED} (${value.length} values)` : REDACTED;

const isSafeFlagScalar = (spec: SafeInvocationFlagSpec, value: unknown): boolean => {
  if (typeof value === "boolean") return spec.type === "boolean";
  if (typeof value === "number")
    return Number.isFinite(value) && (spec.type === "number" || spec.valueType === "integer");
  if (typeof value === "string") {
    const allowed = spec.options ?? spec.choices;
    return allowed !== undefined && allowed.length > 0 && allowed.includes(value);
  }
  return false;
};

const asSafeFlagSpec = (raw: unknown): SafeInvocationFlagSpec | undefined =>
  typeof raw === "object" && raw !== null ? (raw as SafeInvocationFlagSpec) : undefined;

export const summarizeInvocationRecord = (
  values: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, summarizeValue(value)]));

/** Attach resolved dispatcher selections to an invocation snapshot without mutating command flags. */
export const withDispatcherSelectionFlags = <T extends { readonly flags: Readonly<Record<string, unknown>> }>(
  invocation: T,
  selections: CliOutputSelection,
): T & { readonly dispatcherFlags: Readonly<Record<string, unknown>> } => ({
  ...invocation,
  dispatcherFlags: {
    format: selections.resultFormat,
    renderer: selections.rendererMode,
    color: selections.colorMode,
    "log-level": selections.logLevel,
    ...(selections.resultFormat === "json" ? { json: true } : {}),
    ...(selections.trace?.enabled === true ? { trace: true } : {}),
    ...(selections.deprecationWarnings ? {} : { "no-deprecation-warnings": true }),
  },
});

const summarizeFlagEntry = (
  name: string,
  value: unknown,
  spec: SafeInvocationFlagSpec | undefined,
): [string, unknown] => {
  if (spec === undefined || spec.sensitive === true || isSecretFieldName(name)) {
    return [name, maskFlagValue(value)];
  }
  if (Array.isArray(value)) {
    return [
      name,
      spec.multiple === true && value.every((item) => isSafeFlagScalar(spec, item))
        ? [...value]
        : maskFlagValue(value),
    ];
  }
  return [name, isSafeFlagScalar(spec, value) ? value : maskFlagValue(value)];
};

/**
 * Project CLI flags for lifecycle events. Dispatcher selections are evaluated
 * strictly against Lando's dispatcher flag table so a colliding command flag
 * never masks them; command-owned values pass through only when the command
 * spec (or dispatcher flag table) proves them safe: declared, not `sensitive`,
 * not matching the secret-name heuristic, and matching a declared boolean,
 * numeric, or enumerated type. Everything else stays masked.
 */
export const summarizeInvocationFlags = (
  values: Readonly<Record<string, unknown>>,
  definitions?: Readonly<Record<string, unknown>>,
  dispatcherFlags?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
  const entries: Array<[string, unknown]> = [];
  if (dispatcherFlags !== undefined) {
    for (const [name, value] of Object.entries(dispatcherFlags)) {
      entries.push(summarizeFlagEntry(name, value, DISPATCHER_SAFE_FLAGS[name]));
    }
  }
  for (const [name, value] of Object.entries(values)) {
    const declared =
      definitions !== undefined && Object.hasOwn(definitions, name)
        ? asSafeFlagSpec(definitions[name])
        : undefined;
    entries.push(summarizeFlagEntry(name, value, declared ?? DISPATCHER_SAFE_FLAGS[name]));
  }
  return Object.fromEntries(entries);
};

export const summarizeInvocationArgv = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  const summary: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === "--") {
      const count = argv.length - index - 1;
      summary.push(argument);
      if (count > 0) summary.push(`${REDACTED} (${count} passthrough ${count === 1 ? "arg" : "args"})`);
      break;
    }

    const equalsIndex = argument.indexOf("=");
    const flag = equalsIndex === -1 ? argument : argument.slice(0, equalsIndex);
    if (!isFlag(flag)) {
      summary.push(REDACTED);
      continue;
    }

    if (equalsIndex !== -1) {
      summary.push(`${flag}=${REDACTED}`);
      continue;
    }

    summary.push(flag);
    const value = argv[index + 1];
    if (value !== undefined && !isFlag(value)) {
      summary.push(REDACTED);
      index += 1;
    }
  }
  return summary;
};
