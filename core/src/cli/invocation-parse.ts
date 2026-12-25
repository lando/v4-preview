import type { ToolingInputDeclaration } from "@lando/sdk/schema";
import { BUILT_IN_COMMAND_META, resolveTopLevelAliases } from "./built-in-command-meta";
import {
  LANDO_FLAGS,
  type LandoFlagMatch,
  type LandoFlagSpelling,
  RESERVED_OUTPUT_SPELLINGS,
  landoControlRole,
  matchLandoFlag,
} from "./lando-flags";
import type { AttachedFlagValue } from "./spec/metadata";

export const findArgvFlag = <T>(
  argv: ReadonlyArray<string>,
  probe: (arg: string, next: string | undefined) => T | undefined,
): T | undefined => {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--") break;
    const found = probe(arg, argv[index + 1]);
    if (found !== undefined) return found;
  }
  return undefined;
};

const compatibilityHeads = [
  ["scratch"],
  ["recipes"],
  ["share"],
  ["global"],
  ["meta", "recipes"],
  ["meta", "global"],
  ["apps", "scratch"],
  ["app", "config"],
  ["app", "includes"],
  ["app", "agent", "skills"],
  ["agent", "skills"],
] as const;

const commandIdsByToken: ReadonlyMap<string, string> = new Map(
  BUILT_IN_COMMAND_META.flatMap((meta) =>
    [meta.id, ...resolveTopLevelAliases(meta)].map((token) => [token, meta.id] as const),
  ),
);

export const normalizeCompiledCommandArgv = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (argv[0] === "app:config" && argv[1] === "describe") return ["app:config:describe", ...argv.slice(2)];
  if ((argv[0] === "global:config" || argv[0] === "meta:global:config") && argv[1] === "describe")
    return ["meta:global:config:describe", ...argv.slice(2)];
  if (argv[0] === "app:agent:skills" || argv[0] === "agent:skills") {
    const verb = argv[1];
    if (verb === "install" || verb === "update" || verb === "remove") {
      return [`app:agent:skills:${verb}`, ...argv.slice(2)];
    }
    return argv;
  }

  const head = compatibilityHeads.find((words) => words.every((word, index) => argv[index] === word));
  if (head === undefined) return argv;
  const flagIndex = argv.findIndex((token) => token.startsWith("-"));
  const end = flagIndex === -1 ? argv.length : flagIndex;
  for (let length = end; length > head.length; length--) {
    const token = argv.slice(0, length).join(":");
    const commandId = commandIdsByToken.get(token);
    if (commandId !== undefined) {
      // Preserve the existing short global spellings, except the describe projection.
      const outputId =
        argv[0] === "global" && commandId !== "meta:global:config:describe" ? token : commandId;
      return [outputId, ...argv.slice(length)];
    }
  }
  if (argv[0] === "app" && argv[1] === "config") return ["app:config", ...argv.slice(2)];
  return argv;
};

export interface ParsedFlagDefinition {
  readonly name: string;
  readonly allowEmpty: boolean;
  readonly attachedValue: AttachedFlagValue | undefined;
  readonly boolean: boolean;
  readonly integer: boolean;
  readonly min: number | undefined;
  readonly multiple: boolean;
  readonly options: ReadonlyArray<string>;
}

export const flagDefinitionsByToken = (
  definitions: Readonly<Record<string, unknown>>,
): ReadonlyMap<string, ParsedFlagDefinition> => {
  const byToken = new Map<string, ParsedFlagDefinition>();
  for (const [name, candidate] of Object.entries(definitions)) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const attached = "attachedValue" in candidate ? candidate.attachedValue : undefined;
    const definition: ParsedFlagDefinition = {
      name,
      allowEmpty: "allowEmpty" in candidate && candidate.allowEmpty === true,
      attachedValue:
        typeof attached === "object" &&
        attached !== null &&
        "remediation" in attached &&
        typeof attached.remediation === "string"
          ? { remediation: attached.remediation }
          : undefined,
      boolean: "type" in candidate && candidate.type === "boolean",
      integer: "valueType" in candidate && candidate.valueType === "integer",
      min: "min" in candidate && typeof candidate.min === "number" ? candidate.min : undefined,
      multiple: "multiple" in candidate && candidate.multiple === true,
      options:
        "options" in candidate && Array.isArray(candidate.options)
          ? candidate.options.filter((option): option is string => typeof option === "string")
          : [],
    };
    byToken.set(`--${name}`, definition);
    if ("char" in candidate && typeof candidate.char === "string") {
      byToken.set(`-${candidate.char}`, definition);
    }
    if ("aliases" in candidate && Array.isArray(candidate.aliases)) {
      for (const alias of candidate.aliases) {
        if (typeof alias === "string") byToken.set(`--${alias}`, definition);
      }
    }
  }
  return byToken;
};

export interface CommandClaim {
  /** Whether the flag takes the adjacent token as its value. */
  readonly takesNext: boolean;
  /** A control spelling reserved as a whole token, not a declared short option. */
  readonly standaloneOnly?: true;
  readonly selectsService?: true;
}

/** How one owner reads the tokens after its command name. */
export interface OwnerPolicy {
  readonly tail: "none" | "command" | "all";
  readonly claims: (token: string, next: string | undefined) => CommandClaim | undefined;
  /** Table spellings the walker gives Lando before asking claims. */
  readonly reservedOutput: ReadonlyArray<LandoFlagSpelling>;
  readonly expandShortOptions?: true;
  readonly positionalService?: true;
  /** Lando reads `--yes`/`-y` for this owner, after the owner's own claims. */
  readonly consent?: true;
}

/** Normalized command lead, followed by the verbatim tail, with Lando's tokens removed. */
export interface CommandTokens {
  readonly argv: ReadonlyArray<string>;
  /** Where the tail starts or `--` ends flag reading; `argv.length` when neither applies. */
  readonly tailStart: number;
  /** Original bundles kept verbatim, indexed by position, with the offending option for diagnostics. */
  readonly unknownShortOptions?: ReadonlyMap<number, string>;
}

export interface TokenSplit {
  readonly globals: ReadonlyArray<string>;
  readonly controls: ReadonlyArray<string>;
  readonly help: boolean;
  readonly version: boolean;
  readonly command: CommandTokens;
  /** The `--yes`/`-y` tokens of a destructive task, in typed order; absent when there are none. */
  readonly consent?: ReadonlyArray<string>;
}

export const requestsHelp = (controls: ReadonlyArray<string>): boolean =>
  controls.some((control) => landoControlRole(control) === "help");

export const requestsVersion = (controls: ReadonlyArray<string>): boolean =>
  controls.some((control) => landoControlRole(control) === "version");

const isConsentToken = (token: string): boolean => /^(?:--yes|-y)(?:=|$)/u.test(token);

type Selection = {
  readonly owner: "command" | "control" | "global" | "consent";
  readonly consumed: 0 | 1;
  readonly selectsService?: true;
};

type ClassifiedOption = Selection & { readonly token: string };

/** No option in a bundle takes effect unless the entire token is recognized. */
const classifyShortOptions = (
  bundle: string,
  next: string | undefined,
  classify: (token: string, next: string | undefined, bundled: boolean) => Selection | undefined,
):
  | { readonly kind: "options"; readonly options: ReadonlyArray<ClassifiedOption> }
  | { readonly kind: "unknown"; readonly option: string } => {
  const options: ClassifiedOption[] = [];
  for (let index = 1; index < bundle.length; index += 1) {
    const spelling = `-${bundle[index]}`;
    const suffix = bundle.slice(index + 1);
    // `=` explicitly attaches a value, even to a boolean (validation rejects it).
    const selection = classify(
      suffix.startsWith("=") ? spelling + suffix : spelling,
      suffix === "" ? next : undefined,
      true,
    );
    if (selection === undefined) return { kind: "unknown", option: spelling };
    if (suffix.startsWith("=") || (suffix !== "" && selection.consumed === 1)) {
      options.push({
        ...selection,
        token: suffix.startsWith("=") ? spelling + suffix : `${spelling}=${suffix}`,
        consumed: 0,
      });
      break;
    }
    options.push({ ...selection, token: spelling });
  }
  return { kind: "options", options };
};

/**
 * Classify the command region using the typed adjacency, never adjacency
 * created by dropping tokens. Standalone callers only read flags they can use.
 */
export const splitCommandTokens = (
  tokens: ReadonlyArray<string>,
  policy: OwnerPolicy,
  lando: "all" | "output" | "none" = "all",
): TokenSplit => {
  if (policy.tail === "all") {
    return {
      globals: [],
      controls: [],
      help: false,
      version: false,
      command: { argv: tokens, tailStart: 0 },
    };
  }

  const reservedOutput = new Set(policy.reservedOutput);
  const classify = (token: string, next: string | undefined, bundled = false): Selection | undefined => {
    const match = matchLandoFlag(token, next);
    const scopedMatch =
      lando === "all" || (lando === "output" && match?.flag.output === true) ? match : undefined;
    if (scopedMatch !== undefined && reservedOutput.has(scopedMatch.flag.spelling)) {
      return { owner: "global", consumed: scopedMatch.consumed };
    }
    const claim = policy.claims(token, next);
    if (claim !== undefined && (!bundled || !claim.standaloneOnly))
      return {
        owner: "command",
        consumed: claim.takesNext ? 1 : 0,
        ...(claim.selectsService === true ? { selectsService: true } : {}),
      };
    if (policy.consent === true && isConsentToken(token)) return { owner: "consent", consumed: 0 };
    if (scopedMatch === undefined)
      return policy.tail === "command" && match !== undefined && !bundled
        ? { owner: "command", consumed: match.consumed }
        : undefined;
    const role = scopedMatch.flag.role;
    if (bundled && (role === "help" || role === "version")) return undefined;
    return {
      owner: role === "help" || role === "version" ? "control" : "global",
      consumed: scopedMatch.consumed,
    };
  };

  const globals: string[] = [];
  const controls: string[] = [];
  const argv: string[] = [];
  const consent: string[] = [];
  const targets = { command: argv, control: controls, global: globals, consent };
  const unknownShortOptions = new Map<number, string>();
  let tailFrom: number | undefined;
  let positionalService = policy.positionalService === true;
  // Exec's first word might name the service, but only a prefix of recognized
  // flags followed by a separator proves it. Otherwise replay from that word.
  let serviceLead:
    | { readonly index: number; readonly argv: number; readonly globals: number; readonly controls: number }
    | undefined;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (token === "--") {
      serviceLead = undefined;
      tailFrom = index;
      break;
    }
    if (policy.tail === "command" && (token === "-" || !token.startsWith("-"))) {
      if (serviceLead !== undefined) break;
      if (!positionalService || token === "-") {
        tailFrom = index;
        break;
      }
      serviceLead = { index, argv: argv.length, globals: globals.length, controls: controls.length };
      argv.push(token);
      continue;
    }

    const next = tokens[index + 1];
    const selection = classify(token, next);
    if (
      selection === undefined &&
      policy.expandShortOptions &&
      token.length > 2 &&
      token.startsWith("-") &&
      !token.startsWith("--")
    ) {
      const bundle = classifyShortOptions(token, next, classify);
      if (bundle.kind === "unknown") {
        if (serviceLead !== undefined) break;
        unknownShortOptions.set(argv.length, bundle.option);
        argv.push(token);
        continue;
      }
      if (bundle.options.some((option) => option.selectsService === true)) {
        if (serviceLead !== undefined) break;
        positionalService = false;
      }
      for (const option of bundle.options) {
        const target = targets[option.owner];
        target.push(option.token);
        if (option.consumed === 1 && next !== undefined) {
          target.push(next);
          index += 1;
        }
      }
      continue;
    }

    if (selection === undefined && serviceLead !== undefined) break;
    if (selection?.selectsService === true) {
      if (serviceLead !== undefined) break;
      positionalService = false;
    }
    const target = targets[selection?.owner ?? "command"];
    target.push(token);
    if (selection?.consumed === 1 && next !== undefined) {
      target.push(next);
      index += 1;
    }
  }

  if (serviceLead !== undefined) {
    argv.length = serviceLead.argv;
    globals.length = serviceLead.globals;
    controls.length = serviceLead.controls;
    tailFrom = serviceLead.index;
  }
  return {
    globals,
    controls,
    help: requestsHelp(controls),
    version: requestsVersion(controls),
    command: {
      argv: tailFrom === undefined ? argv : [...argv, ...tokens.slice(tailFrom)],
      tailStart: argv.length,
      ...(unknownShortOptions.size === 0 ? {} : { unknownShortOptions }),
    },
    ...(consent.length === 0 ? {} : { consent }),
  };
};

export const NO_CLAIMS = (): CommandClaim | undefined => undefined;

export const nonePolicy = (reservedOutput: boolean): OwnerPolicy => ({
  tail: "none",
  claims: NO_CLAIMS,
  reservedOutput: reservedOutput ? RESERVED_OUTPUT_SPELLINGS : [],
});

/** `lando help`, which reads its own help spellings and `--all`. */
export const HELP_POLICY: OwnerPolicy = {
  tail: "none",
  claims: (token) =>
    token === "--help" || token === "-h" || token === "--all" ? { takesNext: false } : undefined,
  reservedOutput: [],
};

export interface SpecPolicyShape {
  readonly id: string;
  readonly strict?: boolean;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly tail?: "none" | "command" | "all";
  readonly positionalService?: true;
}

/** A non-strict command declaring a `command` arg owns its tail, like `exec`. */
export const specTailKind = (spec: SpecPolicyShape | undefined): "none" | "command" =>
  spec !== undefined && spec.strict === false && spec.args?.command !== undefined ? "command" : "none";

/** The tail kind for a built-in or plugin spec, driven by declarative metadata. */
export const specTailFor = (spec: SpecPolicyShape | undefined): "none" | "command" | "all" =>
  spec?.tail ?? specTailKind(spec);

/** The flags a built-in or plugin spec declares. Attached-only options have no adjacent value slot. */
const specFlagClaims = (
  definitions: Readonly<Record<string, unknown>>,
  positionalService: boolean,
): OwnerPolicy["claims"] => {
  const byToken = flagDefinitionsByToken(definitions);
  return (token, next) => {
    const equalsIndex = token.indexOf("=");
    const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
    const definition = byToken.get(name);
    if (definition === undefined) return undefined;
    return {
      takesNext:
        equalsIndex === -1 && !definition.boolean && definition.attachedValue === undefined && next !== "--",
      ...(positionalService && definition.name === "service" ? { selectsService: true } : {}),
    };
  };
};

const toolingFlagFor = (
  token: string,
  flags: ToolingInputDeclaration["flags"],
): ToolingInputDeclaration["flags"][number] | undefined => {
  if (token === "-" || token === "--" || !token.startsWith("-")) return undefined;
  const long = token.startsWith("--");
  const option = token.slice(long ? 2 : 1);
  const equalsIndex = option.indexOf("=");
  const key = equalsIndex === -1 ? option : option.slice(0, equalsIndex);
  return flags.find((flag) => (long ? flag.name === key : flag.alias === key));
};

const toolingFlagClaims = (declaration: ToolingInputDeclaration | undefined): OwnerPolicy["claims"] => {
  const flags = declaration?.flags ?? [];
  const declaresHelp = flags.some((flag) => flag.name === "help" || flag.alias === "h");
  return (token, next) => {
    const declared = toolingFlagFor(token, flags);
    if (declared !== undefined) {
      if (declared.boolean || token.includes("=")) return { takesNext: false };
      return { takesNext: next !== "--" };
    }
    const control = landoControlRole(token);
    if (control === "version" || (control === "help" && declaresHelp))
      return { takesNext: false, standaloneOnly: true };
    return undefined;
  };
};

/**
 * Tooling tasks and scripts: disabled owns nothing, wrapper owns everything, the rest claim declared
 * flags. A destructive one leaves `--yes`/`-y` to Lando up to the first `--`, unless a flag declares `y`.
 */
export const toolingPolicy = (
  declaration: ToolingInputDeclaration | undefined,
  mode: { readonly disabled?: true; readonly wrapper?: true; readonly destructive?: true } = {},
): OwnerPolicy => {
  if (mode.disabled === true) return { tail: "none", claims: NO_CLAIMS, reservedOutput: [] };
  if (mode.wrapper === true) return { tail: "all", claims: NO_CLAIMS, reservedOutput: [] };
  return {
    tail: "none",
    claims: toolingFlagClaims(declaration),
    reservedOutput: [],
    ...(mode.destructive === true ? { consent: true as const } : {}),
    ...((declaration?.flags.length ?? 0) + (declaration?.args.length ?? 0) > 0
      ? { expandShortOptions: true as const }
      : {}),
  };
};

/** The owner policy for a built-in or plugin spec, driven by its declarative `tail` and `positionalService`. */
export const specOwnerPolicy = (
  spec: SpecPolicyShape,
  definitions: Readonly<Record<string, unknown>>,
): OwnerPolicy => {
  const tail = specTailFor(spec);
  const positionalService = spec.positionalService === true;
  return {
    tail,
    expandShortOptions: true,
    ...(positionalService ? { positionalService: true } : {}),
    claims: tail === "all" ? NO_CLAIMS : specFlagClaims(definitions, positionalService),
    reservedOutput: RESERVED_OUTPUT_SPELLINGS,
  };
};

/** The Lando spellings a command reads itself after its name, in table order. */
export const commandOwnedLandoFlags = (policy: OwnerPolicy): ReadonlyArray<string> => {
  const reserved = new Set(policy.reservedOutput);
  return LANDO_FLAGS.filter(
    (flag) => !reserved.has(flag.spelling) && policy.claims(flag.spelling, undefined) !== undefined,
  ).map((flag) => flag.spelling);
};

export interface LandoFlagsDescriptor {
  readonly afterName: "until-separator" | "command-tail" | "none";
  readonly commandOwned: ReadonlyArray<string>;
}

/** The machine-help placement of Lando's flags for one command policy. */
export const landoFlagsForPolicy = (policy: OwnerPolicy): LandoFlagsDescriptor => ({
  afterName: policy.tail === "none" ? "until-separator" : policy.tail === "command" ? "command-tail" : "none",
  commandOwned: [...commandOwnedLandoFlags(policy)],
});

export interface InvocationHead {
  /** Index of the last command-name token; unused when there is no owner. */
  readonly commandEndIndex: number;
  /** Original indices of the tokens that spell the command name. */
  readonly commandWordIndices: ReadonlyArray<number>;
  /** The normalized command id, when a command name was found. */
  readonly commandId?: string;
  /** Stripped dispatcher tokens encountered before the command region, in original order. */
  readonly headGlobals: ReadonlyArray<string>;
}

const emptyHead = (commandIndex: number, headGlobals: ReadonlyArray<string>): InvocationHead => ({
  commandEndIndex: commandIndex - 1,
  commandWordIndices: [],
  headGlobals,
});

const isLandoOwned = (match: LandoFlagMatch): boolean =>
  match.flag.role === "selection" || match.flag.role === "reserved";

/**
 * Find the command name through interleaved dispatcher flags and normalize
 * multi-word heads. A leading token that is neither a dispatcher flag nor a
 * command word means there is no owner: the dispatcher fails on the first token.
 */
export const resolveInvocationHead = (argv: ReadonlyArray<string>): InvocationHead => {
  const headGlobals: string[] = [];
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (token === undefined) {
      index += 1;
      continue;
    }
    if (token === "--") return emptyHead(index, headGlobals);
    if (token === "-" || !token.startsWith("-")) break;
    const match = matchLandoFlag(token, argv[index + 1]);
    // An unknown leading flag is not a command, and a leading help or version flag is Lando's to answer.
    if (match === undefined || !isLandoOwned(match)) return emptyHead(argv.length, headGlobals);
    const value = argv[index + 1];
    headGlobals.push(token);
    if (match.consumed === 1 && value !== undefined) headGlobals.push(value);
    index += 1 + match.consumed;
  }
  if (index >= argv.length) return emptyHead(argv.length, headGlobals);

  const words: string[] = [];
  const commandWordIndices: number[] = [];
  const globalEntries: Array<{ readonly index: number; readonly tokens: ReadonlyArray<string> }> = [];
  let cursor = index;
  while (cursor < argv.length) {
    const token = argv[cursor];
    if (token === undefined) {
      cursor += 1;
      continue;
    }
    if (token === "--") break;
    if (token === "-" || !token.startsWith("-")) {
      words.push(token);
      commandWordIndices.push(cursor);
      cursor += 1;
      continue;
    }
    const match = matchLandoFlag(token, argv[cursor + 1]);
    if (match === undefined || !isLandoOwned(match)) break;
    const value = argv[cursor + 1];
    globalEntries.push({
      index: cursor,
      tokens: [token, ...(match.consumed === 1 && value !== undefined ? [value] : [])],
    });
    cursor += 1 + match.consumed;
  }

  // Normalization returns one id followed by the words it did not join.
  const normalized = normalizeCompiledCommandArgv(words);
  const consumedWords = words.length - (normalized.length - 1);
  const commandWordTokens = commandWordIndices.slice(0, consumedWords);
  const lastIndex = commandWordTokens.at(-1) ?? index;
  const commandId = normalized[0] ?? words[0];
  return {
    commandEndIndex: lastIndex,
    commandWordIndices: commandWordTokens,
    ...(commandId === undefined ? {} : { commandId }),
    headGlobals: [
      ...headGlobals,
      ...globalEntries.filter((entry) => entry.index < lastIndex).flatMap((entry) => entry.tokens),
    ],
  };
};

/** Without a declaration for the owner, a bare `-` anywhere after the command word may be a payload. */
export const possiblePayloadStdout = (argv: ReadonlyArray<string>, head: InvocationHead): boolean =>
  head.commandId !== undefined && argv.slice(head.commandEndIndex + 1).includes("-");

export interface InvocationSplit extends TokenSplit {
  /** The subset of `globals` typed after the command name, for owner-aware errors. */
  readonly globalsAfterName: ReadonlyArray<string>;
}

/**
 * Classify tokens up to and between command words, then delegate the command
 * region to `splitCommandTokens`. A flag's value comes from its original
 * neighbor in argv, not an adjacency created by removing other tokens.
 */
export const splitInvocation = (
  argv: ReadonlyArray<string>,
  head: InvocationHead,
  policy: OwnerPolicy,
): InvocationSplit => {
  const globals: string[] = [];
  const controls: string[] = [];
  const preCommand: string[] = [];
  const commandWords = new Set(head.commandWordIndices);
  let landoReading = true;
  let index = 0;

  while (index < argv.length && index <= head.commandEndIndex) {
    const token = argv[index];
    if (token === undefined) {
      index += 1;
      continue;
    }
    if (commandWords.has(index)) {
      index += 1;
      continue;
    }
    if (!landoReading) {
      preCommand.push(token);
      index += 1;
      continue;
    }
    if (token === "--") {
      landoReading = false;
      preCommand.push(token);
      index += 1;
      continue;
    }
    const next = argv[index + 1];
    const match = matchLandoFlag(token, next);
    if (match !== undefined && isLandoOwned(match)) {
      globals.push(token);
      if (match.consumed === 1 && next !== undefined) globals.push(next);
      index += 1 + match.consumed;
      continue;
    }
    if (match !== undefined) {
      controls.push(token);
      index += 1;
      continue;
    }
    preCommand.push(token);
    index += 1;
  }

  const afterName = splitCommandTokens(argv.slice(index), policy);
  const allControls = [...controls, ...afterName.controls];
  return {
    globals: [...globals, ...afterName.globals],
    controls: allControls,
    help: requestsHelp(allControls),
    version: requestsVersion(allControls),
    command: {
      argv: [...preCommand, ...afterName.command.argv],
      tailStart: preCommand.length + afterName.command.tailStart,
      ...(afterName.command.unknownShortOptions === undefined
        ? {}
        : {
            unknownShortOptions: new Map(
              [...afterName.command.unknownShortOptions].map(([position, option]) => [
                preCommand.length + position,
                option,
              ]),
            ),
          }),
    },
    globalsAfterName: afterName.globals,
    ...(afterName.consent === undefined ? {} : { consent: afterName.consent }),
  };
};
