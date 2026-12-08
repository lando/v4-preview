import { MalformedCliFlagValueError, UnknownCliFlagError } from "@lando/sdk/errors";
import type { CommandTokens } from "./command-tokens";
import { type FlagDefinition, flagDefinitionsByToken } from "./flag-tokens";
import { landoControlRole, matchLandoFlag } from "./lando-flags";

type FlagValueIssue = MalformedCliFlagValueError["issue"];

const flagToken = (arg: string): string => {
  const equalsIndex = arg.indexOf("=");
  return equalsIndex === -1 ? arg : arg.slice(0, equalsIndex);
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

const malformedFlagValue = (
  definition: FlagDefinition,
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
