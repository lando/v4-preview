import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import {
  type CommandHelpEntry,
  type CommandHelpOptions,
  type CommandHelpSpec,
  renderCommandHelp,
} from "./cli-help";
import type { CommandTokens } from "./command-tokens";
import { bindCommandPositionals, parseCommandTokens, setParsedFlag } from "./compiled-argv";
import { specTailKind } from "./flag-claims";
import { validateCommandCliFlags } from "./flag-value-validation";
import { type ResultFormat, advertisedOptInFormats } from "./format-flags";
import { typeableName } from "./help-names";
import { pluginFlagDefinitions } from "./plugin-flag-definitions";

export const pluginOwnedCliFlagError = (
  spec: Pick<ExecutableCommandSpec, "id" | "flags" | "strict" | "args">,
  tokens: CommandTokens,
) =>
  validateCommandCliFlags({
    tokens,
    definitions: pluginFlagDefinitions(spec),
    allowUnknownFlags: spec.strict === false,
    ...(specTailKind(spec) === "command" ? { commandTail: { commandName: spec.id } } : {}),
  });

export const pluginOwnedCommandInputFromArgv = (
  spec: Pick<ExecutableCommandSpec, "flags" | "args" | "strict">,
  tokens: CommandTokens,
  /** Lando's selected result format; a spec that declares `format` or `json` reads it there. */
  resultFormat?: ResultFormat,
): {
  readonly flags: Readonly<Record<string, unknown>>;
  readonly args: Readonly<Record<string, unknown>>;
  readonly raw: ReadonlyArray<string>;
} => {
  const flagDefinitions = pluginFlagDefinitions(spec);
  const { flags, positionals } = parseCommandTokens(tokens, flagDefinitions, {
    strict: spec.strict !== false,
    storeValue: (target, flagName, value, definition) => {
      const specFlag = spec.flags?.[flagName];
      if (specFlag?.type === "number" && specFlag.valueType !== "integer") {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) target[flagName] = parsed;
        return;
      }
      setParsedFlag(target, flagName, value, definition);
    },
  });
  if (resultFormat !== undefined) {
    if (spec.flags?.format !== undefined) flags.format = resultFormat;
    if (spec.flags?.json !== undefined) flags.json = resultFormat === "json";
  }
  return { flags, ...bindCommandPositionals(positionals, spec.args) };
};

export const renderPluginOwnedCommandHelp = (
  spec: ExecutableCommandSpec,
  options?: Pick<CommandHelpOptions, "styled" | "resolution"> & { readonly aliases?: readonly string[] },
): string => {
  const args: CommandHelpSpec["args"] = Object.fromEntries(
    Object.entries(spec.args ?? {}).map(([name, definition]) => [
      name,
      {
        type: "option",
        ...(definition.description === undefined ? {} : { description: definition.description }),
        ...(definition.stdio === undefined ? {} : { stdio: definition.stdio }),
        ...(definition.options === undefined ? {} : { options: definition.options }),
        ...(definition.required === undefined ? {} : { required: definition.required }),
        ...(definition.multiple === undefined ? {} : { multiple: definition.multiple }),
      },
    ]),
  );
  const advertisedFormats = advertisedOptInFormats(spec);
  const entry: CommandHelpEntry = {
    spec: {
      id: spec.id,
      summary: spec.summary ?? "",
      args,
      flags: pluginFlagDefinitions(spec),
      ...(spec.strict === undefined ? {} : { strict: spec.strict }),
      ...(advertisedFormats.length === 0 ? {} : { advertisedFormats }),
    },
    status: { kind: "implemented" },
  };
  const names = typeableName({ canonicalId: spec.id, builtInAliases: options?.aliases ?? [] });
  return renderCommandHelp(entry, names, options);
};
