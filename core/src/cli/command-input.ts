import {
  CommandInputValidationError,
  MalformedCliFlagValueError,
  UnknownCliFlagError,
} from "@lando/sdk/errors";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { suggestionForUnknownKey } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import {
  BUILT_IN_COMMAND_META_BY_ID,
  type BuiltInCommandMeta,
  resolveTopLevelAliases,
} from "./built-in-command-meta";
import { typeableName } from "./cold-help";
import { type CliInvocationSnapshot, newInvocationId } from "./command-lifecycle";
import { commandStdioRequest } from "./command-stdio";
import { DEFAULT_RESULT_FORMAT, type ResultFormat, resolveResultFormat } from "./format-flags";
import {
  type CommandTokens,
  type ParsedFlagDefinition,
  flagDefinitionsByToken,
  nonePolicy,
  specOwnerPolicy,
  splitCommandTokens,
} from "./invocation-parse";
import { landoControlRole, matchLandoFlag } from "./lando-flags";
import { DEFAULT_RENDERER_MODE, type RendererMode } from "./renderer-selection";
import type { CompiledCommandInput } from "./spec/command-spec";
import { formatFlagDefsForCommand } from "./spec/format-capabilities";
import type { CliArgDefinition, CliFlagDefinition } from "./spec/metadata";

export const commandMetaForId = (commandId: string): BuiltInCommandMeta | undefined =>
  BUILT_IN_COMMAND_META_BY_ID[commandId];

export const commandName = (
  id: string,
  command: Pick<BuiltInCommandMeta, "id" | "topLevelAlias" | "aliases">,
): string => {
  const aliases = resolveTopLevelAliases(command);
  if (aliases.length === 0) return id;
  const nonFlagAlias = aliases.find((alias) => !alias.startsWith("-"));
  if (nonFlagAlias !== undefined) return nonFlagAlias;
  return aliases[0] ?? id;
};

/** Typeable invocation shape for command-structure misuse errors. */
export const commandStructureExample = (commandId: string): string | undefined => {
  const command = commandMetaForId(commandId);
  if (command === undefined) return undefined;
  const name = commandName(commandId, command);
  if (command.usage !== undefined && command.usage.length > 0) return `lando ${name} ${command.usage}`;
  const definitions = Object.entries(command.args ?? {});
  const repeatable = command.strict === false && definitions.length === 1;
  const args = definitions.map(([argName, definition]) => {
    const label = `${argName.toUpperCase()}${repeatable ? "..." : ""}`;
    return definition.required === true ? `<${label}>` : `[${label}]`;
  });
  return args.length === 0 ? `lando ${name}` : `lando ${name} ${args.join(" ")}`;
};

export const flagDefinitionsForCommand = (command: Parameters<typeof formatFlagDefsForCommand>[0]) =>
  formatFlagDefsForCommand(command);

export const argDefinitionsForCommand = (
  command: Pick<BuiltInCommandMeta, "args">,
): Readonly<Record<string, CliArgDefinition>> => command.args ?? {};

export const argStdioDescription = (arg: {
  readonly description?: string;
  readonly stdio?: "stdin" | "stdout";
}): string | undefined => {
  if (arg.stdio === undefined) return arg.description;
  const sentence = {
    stdin: "Use - to read from stdin.",
    stdout: "Use - to write to stdout.",
  }[arg.stdio];
  return arg.description ? `${arg.description} ${sentence}` : sentence;
};

export const flagNameByToken = (
  flags: Readonly<Record<string, CliFlagDefinition>>,
): ReadonlyMap<string, string> => {
  const out = new Map<string, string>();
  for (const [name, definition] of Object.entries(flags)) {
    out.set(`--${name}`, name);
    for (const alias of definition.aliases ?? []) out.set(`--${alias}`, name);
    if (definition.char !== undefined) out.set(`-${definition.char}`, name);
  }
  return out;
};

export const parseFlagValue = (
  definition: CliFlagDefinition,
  value: string | boolean,
): string | number | boolean | undefined => {
  if (definition.valueType === "integer" && typeof value === "string") {
    const parsed = Number(value);
    return Number.isInteger(parsed) ? parsed : undefined;
  }
  return value;
};

export const setParsedFlag = (
  flags: Record<string, unknown>,
  name: string,
  value: string | boolean,
  definition: CliFlagDefinition,
): void => {
  const parsed = parseFlagValue(definition, value);
  // undefined means the value was unparseable (e.g. non-numeric --tail): leave the flag unset.
  if (parsed === undefined) return;
  if (definition.multiple === true) {
    const existing = flags[name];
    flags[name] = Array.isArray(existing) ? [...existing, parsed] : [parsed];
    return;
  }
  flags[name] = parsed;
};

export interface ParsedFlagsAndPositionals {
  readonly flags: Record<string, unknown>;
  readonly positionals: ReadonlyArray<string>;
}

/**
 * Split an already-normalized argv into recognized flags and positionals.
 *
 * - `--` ends flag parsing; every later token is a positional.
 * - `--flag=value` and `--flag value` both bind `value`; a boolean flag never consumes the next token.
 * - Callers validate flag values and require `=` for attached-only options before parsing.
 * - Bare `-` is always kept as a positional (stdio selector), even when `strict` is true.
 * - Other unrecognized `-x` tokens are kept as positionals only when `strict` is false.
 */
export const parseFlagsAndPositionals = (
  normalizedArgv: ReadonlyArray<string>,
  flagDefinitions: Readonly<Record<string, CliFlagDefinition>>,
  options: {
    readonly strict: boolean;
    readonly storeValue?: (
      flags: Record<string, unknown>,
      name: string,
      value: string,
      definition: CliFlagDefinition,
    ) => void;
  },
): ParsedFlagsAndPositionals => {
  const flagTokens = flagNameByToken(flagDefinitions);
  const storeValue = options.storeValue ?? setParsedFlag;
  const flags: Record<string, unknown> = {};
  const positionals: string[] = [];

  for (let index = 0; index < normalizedArgv.length; index += 1) {
    const arg = normalizedArgv[index];
    if (arg === undefined) continue;
    if (arg === "--") {
      positionals.push(...normalizedArgv.slice(index + 1));
      break;
    }

    const equalsIndex = arg.indexOf("=");
    const token = equalsIndex === -1 ? arg : arg.slice(0, equalsIndex);
    const flagName = flagTokens.get(token);
    if (flagName !== undefined) {
      const definition = flagDefinitions[flagName] ?? {};
      if (definition.type === "boolean") {
        setParsedFlag(flags, flagName, true, definition);
        continue;
      }
      if (equalsIndex === -1 && definition.attachedValue !== undefined) continue;
      const value = equalsIndex === -1 ? normalizedArgv[index + 1] : arg.slice(equalsIndex + 1);
      if (value === undefined) continue;
      storeValue(flags, flagName, value, definition);
      if (equalsIndex === -1) index += 1;
      continue;
    }

    if (arg === "-" || !options.strict || !arg.startsWith("-")) positionals.push(arg);
  }

  return { flags, positionals };
};

/** Interpret the normalized lead, never the literal command tail. */
export const parseCommandTokens = (
  tokens: CommandTokens,
  flags: Readonly<Record<string, CliFlagDefinition>>,
  options: Parameters<typeof parseFlagsAndPositionals>[2],
) => {
  const lead = parseFlagsAndPositionals(tokens.argv.slice(0, tokens.tailStart), flags, options);
  const explicitSeparator = tokens.argv[tokens.tailStart] === "--";
  return {
    flags: lead.flags,
    positionals: [...lead.positionals, ...tokens.argv.slice(tokens.tailStart + (explicitSeparator ? 1 : 0))],
    ...(explicitSeparator ? { separatorAt: lead.positionals.length } : {}),
  };
};

export const bindCommandPositionals = (
  positionals: ReadonlyArray<string>,
  definitions: Readonly<Record<string, { readonly multiple?: boolean }>> = {},
  options: { readonly includeEmptyMultiple?: true } = {},
) => {
  const args: Record<string, unknown> = {};
  const entries = Object.entries(definitions);
  for (const [index, [name, definition]] of entries.entries()) {
    if (definition.multiple === true) {
      if (index < positionals.length || options.includeEmptyMultiple) args[name] = positionals.slice(index);
      return { args, raw: [] };
    }
    const value = positionals[index];
    if (value !== undefined) args[name] = value;
  }
  return { args, raw: positionals.slice(entries.length) };
};

/**
 * Read one string-valued flag at `argv[index]` for hand-rolled scanners.
 * Accepts `--name=value`, `--name value`, `-c value`, and `-c=value`; returns how many tokens it used.
 */
export const parseStringFlag = (
  argv: ReadonlyArray<string>,
  index: number,
  longName: string,
  shortName?: string,
): { readonly value: string; readonly consumed: number } | undefined => {
  const arg = argv[index];
  if (arg === undefined) return undefined;
  const longEq = `--${longName}=`;
  if (arg.startsWith(longEq)) return { value: arg.slice(longEq.length), consumed: 1 };
  if (arg === `--${longName}` || (shortName !== undefined && arg === `-${shortName}`)) {
    const next = argv[index + 1];
    if (next === undefined) return undefined;
    return { value: next, consumed: 2 };
  }
  if (shortName !== undefined) {
    const shortEq = `-${shortName}=`;
    if (arg.startsWith(shortEq)) return { value: arg.slice(shortEq.length), consumed: 1 };
  }
  return undefined;
};

/** Decide CLI diagnostic routing without granting a stream or invoking a command parser. */
export const commandRequestsPayloadStdout = (
  spec: Pick<ExecutableCommandSpec, "args" | "strict">,
  tokens: CommandTokens,
  flags: Readonly<Record<string, CliFlagDefinition>>,
): boolean => {
  if (!Object.values(spec.args ?? {}).some((arg) => arg.stdio === "stdout")) return false;
  const { positionals } = parseCommandTokens(tokens, flags, { strict: spec.strict !== false });
  return commandStdioRequest(spec, bindCommandPositionals(positionals, spec.args).args).stdout === true;
};

export class InvalidCliInvocationError extends Schema.TaggedError<InvalidCliInvocationError>()(
  "InvalidCliInvocationError",
  {
    message: Schema.String,
    commandId: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export const commandInputOptionError = (
  input: { readonly target: string; readonly kind: "flag" | "arg"; readonly field: string },
  value: unknown,
  options: readonly string[] | undefined,
): CommandInputValidationError | undefined => {
  if (options === undefined || (typeof value === "string" && options.includes(value))) return undefined;
  const suggestion = typeof value === "string" ? suggestionForUnknownKey(value, options) : undefined;
  return new CommandInputValidationError({
    ...input,
    reason: "option",
    message: `${input.target} does not accept that ${input.field}.`,
    remediation: `${suggestion === undefined ? "" : `${suggestion} `}${input.field} takes one of: ${options.join(", ")}.`,
  });
};

type FlagValueIssue = MalformedCliFlagValueError["issue"];

const flagToken = (arg: string): string => {
  const equalsIndex = arg.indexOf("=");
  return equalsIndex === -1 ? arg : arg.slice(0, equalsIndex);
};

const malformedFlagValue = (
  definition: ParsedFlagDefinition,
  issue: FlagValueIssue,
): MalformedCliFlagValueError => {
  const { name: flag, min, options, attachedValue } = definition;
  const option = `--${flag}`;
  const remediation =
    issue === "invalid_integer"
      ? min === undefined
        ? `Supply ${option} with a whole integer.`
        : `Supply ${option} with a whole integer of at least ${min}.`
      : issue === "invalid_option"
        ? options.length > 0
          ? `Supply ${option} with one of: ${options.join(", ")}.`
          : `Supply ${option} with one of its declared values.`
        : issue === "unexpected"
          ? `Do not supply a value for ${option}.`
          : issue === "repeated"
            ? `Supply ${option} only once.`
            : (attachedValue?.remediation ?? `Supply a non-empty value for ${option}.`);
  return new MalformedCliFlagValueError({
    message: `${option} has a malformed value.`,
    flag,
    issue,
    remediation,
  });
};

export const validateUnknownCliFlags = (
  argv: ReadonlyArray<string>,
  definitions: Readonly<Record<string, unknown>>,
  options?: {
    readonly unknownShortOptions: CommandTokens["unknownShortOptions"];
    readonly commandTail: { readonly commandName: string } | undefined;
  },
): UnknownCliFlagError | undefined => {
  const byToken = flagDefinitionsByToken(definitions);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") continue;
    const token = flagToken(arg);
    const definition = byToken.get(token);
    if (definition !== undefined) {
      if (!definition.boolean && definition.attachedValue === undefined && !arg.includes("=")) index += 1;
      continue;
    }
    const reportedToken =
      options?.unknownShortOptions?.get(index) ?? (token.startsWith("--") ? token : token.slice(0, 2));
    const standalone =
      options?.unknownShortOptions?.has(index) && landoControlRole(reportedToken) !== undefined
        ? "Lando's help and version flags must stand alone. "
        : "";
    const tail = options?.commandTail;
    return new UnknownCliFlagError({
      message: `Nonexistent flag: ${reportedToken}`,
      flag: reportedToken,
      remediation:
        standalone +
        (tail === undefined
          ? "Remove the unknown flag or run the command with --help to inspect supported flags."
          : `Put the command after \`--\`: \`lando ${tail.commandName} -- <command>\`. Run \`lando ${tail.commandName} --help\` for its flags.`),
    });
  }
  return undefined;
};

export const validateCliFlagValues = (
  argv: ReadonlyArray<string>,
  definitions: Readonly<Record<string, unknown>>,
): MalformedCliFlagValueError | undefined => {
  const byToken = flagDefinitionsByToken(definitions);
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined || arg === "--") break;
    const definition = byToken.get(flagToken(arg));
    if (definition === undefined) continue;
    const equalsIndex = arg.indexOf("=");
    if (definition.boolean) {
      if (equalsIndex !== -1) return malformedFlagValue(definition, "unexpected");
      continue;
    }
    if (seen.has(definition.name) && !definition.multiple) {
      return malformedFlagValue(definition, "repeated");
    }
    seen.add(definition.name);

    if (equalsIndex === -1 && definition.attachedValue !== undefined) {
      return malformedFlagValue(definition, "missing");
    }
    const value = equalsIndex === -1 ? argv[index + 1] : arg.slice(equalsIndex + 1);
    if (value === undefined) return malformedFlagValue(definition, "missing");
    if (value === "" && (definition.attachedValue !== undefined || !definition.allowEmpty)) {
      return malformedFlagValue(definition, "empty");
    }
    if (equalsIndex === -1 && byToken.has(flagToken(value))) {
      return malformedFlagValue(definition, "missing");
    }
    // A flag-shaped Lando occurrence in the value slot is a missing value: the
    // walker gave the adjacent token to this flag, never to Lando.
    if (equalsIndex === -1 && matchLandoFlag(value, undefined) !== undefined) {
      return malformedFlagValue(definition, "missing");
    }
    if (
      definition.integer &&
      (!/^-?\d+$/.test(value) ||
        !Number.isInteger(Number(value)) ||
        (definition.min !== undefined && Number(value) < definition.min))
    ) {
      return malformedFlagValue(definition, "invalid_integer");
    }
    if (definition.options.length > 0 && !definition.options.includes(value)) {
      return malformedFlagValue(definition, "invalid_option");
    }
    if (equalsIndex === -1) index += 1;
  }
  return undefined;
};

export const validateCommandCliFlags = (input: {
  readonly tokens: CommandTokens;
  readonly definitions: Readonly<Record<string, unknown>>;
  readonly allowUnknownFlags: boolean;
  /** Present when the command owns a tail; the remediation names it. */
  readonly commandTail?: { readonly commandName: string };
}): MalformedCliFlagValueError | UnknownCliFlagError | undefined => {
  const commandTail = input.commandTail;
  const lead = input.tokens.argv.slice(0, input.tokens.tailStart);
  const unknown =
    commandTail !== undefined || !input.allowUnknownFlags
      ? validateUnknownCliFlags(lead, input.definitions, {
          unknownShortOptions: input.tokens.unknownShortOptions,
          commandTail,
        })
      : undefined;
  if (unknown !== undefined) return unknown;
  return validateCliFlagValues(lead, input.definitions);
};

export type BuiltInInputError =
  | MalformedCliFlagValueError
  | UnknownCliFlagError
  | InvalidCliInvocationError
  | CommandInputValidationError;

export interface ParsedBuiltInInvocation {
  readonly input: CompiledCommandInput;
  readonly snapshot: CliInvocationSnapshot;
}

export const createInvocationSnapshot = (
  commandId: string,
  input: Pick<CompiledCommandInput, "argv" | "args" | "flags">,
  context?: CliInvocationContext,
  options: {
    readonly invocationId?: string;
    readonly parentInvocationId?: string;
    readonly flagDefinitions?: Readonly<Record<string, unknown>>;
    readonly argDefinitions?: Readonly<Record<string, unknown>>;
  } = {},
): CliInvocationSnapshot => ({
  commandId,
  argv: input.argv,
  args: input.args,
  flags: input.flags,
  ...(options.flagDefinitions === undefined ? {} : { flagDefinitions: options.flagDefinitions }),
  ...(options.argDefinitions === undefined ? {} : { argDefinitions: options.argDefinitions }),
  cwd: context?.cwd ?? process.cwd(),
  invocationId: options.invocationId ?? newInvocationId(),
  ...(options.parentInvocationId === undefined ? {} : { parentInvocationId: options.parentInvocationId }),
});

/**
 * Validate flags, extra positionals, and arg options, bind positionals, and build
 * the immutable `CompiledCommandInput` + `CliInvocationSnapshot` in one pass.
 */
export const parseBuiltInCommandInput = (params: {
  readonly meta: BuiltInCommandMeta;
  readonly tokens: CommandTokens;
  readonly rendererMode: RendererMode;
  readonly resultFormat: ResultFormat;
  readonly commandTail: boolean;
  readonly context?: CliInvocationContext;
  readonly signal?: AbortSignal;
}): Result.Result<ParsedBuiltInInvocation, BuiltInInputError> => {
  const { meta, tokens, rendererMode, resultFormat, commandTail, context, signal } = params;
  const commandId = meta.id;
  const flagDefinitions = flagDefinitionsForCommand(meta);
  const policy = specOwnerPolicy(meta, flagDefinitions);

  if (policy.tail === "all") {
    const flags: Record<string, unknown> = { format: resultFormat };
    if (resultFormat === "json") flags.json = true;
    const input: CompiledCommandInput = {
      argv: tokens.argv,
      parsedArgv: tokens.argv,
      flags,
      args: {},
      rendererMode,
      resultFormat,
      hostIo: "cli",
      ...(context === undefined ? {} : { context }),
      ...(signal === undefined ? {} : { signal }),
    };
    return Result.succeed({
      input,
      snapshot: createInvocationSnapshot(commandId, input, context, { flagDefinitions }),
    });
  }

  const flagError = validateCommandCliFlags({
    tokens,
    definitions: flagDefinitions,
    allowUnknownFlags: meta.strict === false,
    ...(commandTail
      ? {
          commandTail: {
            commandName: typeableName({
              canonicalId: commandId,
              builtInAliases: resolveTopLevelAliases(meta),
            }).primary,
          },
        }
      : {}),
  });
  if (flagError !== undefined) return Result.fail(flagError);

  const { flags, positionals, separatorAt } = parseCommandTokens(tokens, flagDefinitions, {
    strict: meta.strict !== false,
  });

  const argEntries = Object.entries(meta.args ?? {});
  if (meta.strict !== false && !argEntries.some(([, definition]) => definition.multiple === true)) {
    const extra = positionals[argEntries.length];
    if (extra !== undefined) {
      return Result.fail(
        new InvalidCliInvocationError({
          message: `Unexpected argument: ${extra}`,
          commandId,
          remediation: `Example: ${commandStructureExample(commandId) ?? `lando ${commandId}`}`,
        }),
      );
    }
  }

  const { args } = bindCommandPositionals(positionals, argDefinitionsForCommand(meta), {
    includeEmptyMultiple: true,
  });

  for (const [field, definition] of argEntries) {
    if (definition.options === undefined) continue;
    const value = args[field];
    if (value === undefined) continue;
    for (const occurrence of definition.multiple === true && Array.isArray(value) ? value : [value]) {
      const error = commandInputOptionError(
        { target: commandId, kind: "arg", field },
        occurrence,
        definition.options,
      );
      if (error !== undefined) return Result.fail(error);
    }
  }

  flags.format = resultFormat;
  if (resultFormat === "json") flags.json = true;

  const input: CompiledCommandInput = {
    argv: tokens.argv,
    ...(meta.strict === false ? { parsedArgv: positionals } : {}),
    ...(policy.tail === "command" && separatorAt !== undefined ? { separatorAt } : {}),
    flags,
    args,
    rendererMode,
    resultFormat,
    hostIo: "cli",
    ...(context === undefined ? {} : { context }),
    ...(signal === undefined ? {} : { signal }),
  };
  return Result.succeed({
    input,
    snapshot: createInvocationSnapshot(commandId, input, context, {
      flagDefinitions,
      ...(meta.args === undefined ? {} : { argDefinitions: meta.args }),
    }),
  });
};

/**
 * Pure argv-to-input parser for standalone callers and tests (no dispatcher split required).
 */
export const compiledCommandInputFromArgv = (
  commandId: string,
  argv: ReadonlyArray<string>,
  options: {
    /** The dispatcher's already split tokens; omitted by callers without one. */
    readonly tokens?: CommandTokens;
    readonly rendererMode?: RendererMode;
    readonly resultFormat?: ResultFormat;
    readonly signal?: AbortSignal;
    readonly context?: CliInvocationContext;
  } = {},
): CompiledCommandInput => {
  const { tokens: suppliedTokens, ...inputOptions } = options;
  const rendererMode = inputOptions.rendererMode ?? DEFAULT_RENDERER_MODE;
  const meta = commandMetaForId(commandId);
  const flagDefinitions = meta === undefined ? {} : flagDefinitionsForCommand(meta);
  const policy = meta === undefined ? nonePolicy(true) : specOwnerPolicy(meta, flagDefinitions);
  let tokens: CommandTokens;
  let standaloneGlobals: ReadonlyArray<string> | undefined;
  if (suppliedTokens === undefined) {
    const split = splitCommandTokens(argv, policy, "output");
    tokens = split.command;
    standaloneGlobals = split.globals;
  } else {
    tokens = suppliedTokens;
  }

  if (policy.tail === "all") {
    const effectiveResultFormat = inputOptions.resultFormat ?? DEFAULT_RESULT_FORMAT;
    const flags: Record<string, unknown> = { format: effectiveResultFormat };
    if (effectiveResultFormat === "json") flags.json = true;
    return {
      argv,
      parsedArgv: argv,
      flags,
      args: {},
      ...inputOptions,
      rendererMode,
      resultFormat: effectiveResultFormat,
      hostIo: "cli",
    };
  }

  const formatResolution =
    standaloneGlobals !== undefined && standaloneGlobals.length > 0
      ? resolveResultFormat({ argv: standaloneGlobals, rendererMode })
      : undefined;
  const effectiveResultFormat =
    inputOptions.resultFormat ?? formatResolution?.format ?? DEFAULT_RESULT_FORMAT;

  if (meta === undefined) {
    const flags: Record<string, unknown> = { format: effectiveResultFormat };
    if (effectiveResultFormat === "json") flags.json = true;
    return {
      argv,
      flags,
      args: {},
      ...inputOptions,
      rendererMode,
      resultFormat: effectiveResultFormat,
      hostIo: "cli",
    };
  }

  if (suppliedTokens === undefined) {
    const flagValueError = validateCliFlagValues(tokens.argv.slice(0, tokens.tailStart), flagDefinitions);
    if (flagValueError !== undefined) throw flagValueError;
  }
  const { flags, positionals, separatorAt } = parseCommandTokens(tokens, flagDefinitions, {
    strict: meta.strict !== false,
  });
  const { args } = bindCommandPositionals(positionals, argDefinitionsForCommand(meta), {
    includeEmptyMultiple: true,
  });

  flags.format = effectiveResultFormat;
  if (effectiveResultFormat === "json") flags.json = true;

  return {
    argv: tokens.argv,
    ...(meta.strict === false ? { parsedArgv: positionals } : {}),
    ...(policy.tail === "command" && separatorAt !== undefined ? { separatorAt } : {}),
    flags,
    args,
    ...inputOptions,
    rendererMode,
    resultFormat: effectiveResultFormat,
    hostIo: "cli",
  };
};
