import { Effect, Layer, Schema } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { commandInputOptionError } from "./command-input-options";
import type { CommandTokens } from "./command-tokens";
import { commandStructureExample, flagDefinitionsForCommand, parseCommandTokens } from "./compiled-argv";
import { compiledCommandInputFromArgv } from "./compiled-input";
import { runCompiledCommand } from "./compiled-runtime";
import { validateCommandCliFlags } from "./flag-value-validation";
import { typeableName } from "./help-names";
import { type LandoCommandSpec, resolveTopLevelAliases } from "./spec/command-spec";

class InvalidCliInvocationError extends Schema.TaggedError<InvalidCliInvocationError>()(
  "InvalidCliInvocationError",
  {
    message: Schema.String,
    commandId: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

const builtInCliInputError = (input: BuiltInCliValidation) => {
  const { spec, tokens, context } = input;
  const commandId = spec.id;
  const flags = flagDefinitionsForCommand(spec);
  const flagError = validateCommandCliFlags({
    tokens,
    definitions: flags,
    allowUnknownFlags: spec.strict === false,
    ...(input.commandTail
      ? {
          commandTail: {
            commandName: typeableName({
              canonicalId: commandId,
              builtInAliases: resolveTopLevelAliases(spec),
            }).primary,
          },
        }
      : {}),
  });
  if (flagError !== undefined) return flagError;

  const definitions = Object.entries(spec.args ?? {});
  if (spec.strict !== false && !definitions.some(([, definition]) => definition.multiple === true)) {
    const { positionals } = parseCommandTokens(tokens, flags, { strict: true });
    const extra = positionals[definitions.length];
    if (extra !== undefined) {
      return new InvalidCliInvocationError({
        message: `Unexpected argument: ${extra}`,
        commandId,
        remediation: `Example: ${commandStructureExample(commandId) ?? `lando ${commandId}`}`,
      });
    }
  }
  if (!definitions.some(([, definition]) => definition.options !== undefined)) return undefined;
  const { args } = compiledCommandInputFromArgv(commandId, tokens.argv, { tokens, context });
  for (const [field, definition] of definitions) {
    const value = args[field];
    if (value === undefined) continue;
    for (const occurrence of definition.multiple === true && Array.isArray(value) ? value : [value]) {
      const error = commandInputOptionError(
        { target: commandId, kind: "arg", field },
        occurrence,
        definition.options,
      );
      if (error !== undefined) return error;
    }
  }
  return undefined;
};

interface BuiltInCliValidation {
  readonly spec: LandoCommandSpec;
  readonly tokens: CommandTokens;
  readonly context: CliInvocationContext;
  readonly commandTail: boolean;
}

export const rejectBuiltInCliInput = async (input: BuiltInCliValidation): Promise<boolean> => {
  const error = builtInCliInputError(input);
  if (error === undefined) return false;
  await runCompiledCommand(Effect.fail(error), Layer.empty, () => undefined, {
    context: input.context,
    preCommand: true,
    usage: true,
  });
  return true;
};
