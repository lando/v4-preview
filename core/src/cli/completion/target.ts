import type { ToolingInputDeclaration } from "@lando/sdk/schema";
import { BUILT_IN_COMMAND_META_BY_ID } from "../built-in-command-meta";
import type { CommandCatalogEntry } from "../command-catalog";
import {
  HELP_POLICY,
  type OwnerPolicy,
  nonePolicy,
  specOwnerPolicy,
  toolingPolicy,
} from "../invocation-parse";
import type { PluginCommandInputs } from "../plugin-command-inputs";
import { pluginFlagDefinitions } from "../plugin-flag-definitions";
import {
  UNIVERSAL_FORMAT_FLAG_NAMES,
  UNIVERSAL_RESULT_FORMATS,
  commandResultFormats,
  formatFlagDefsForCommand,
} from "../spec/format-capabilities";
import { acceptsRawArguments } from "../tooling-availability";

/** A flag or positional as completion needs it. It carries no default, which may be secret. */
export interface CompletionInput {
  readonly name: string;
  readonly description?: string;
  readonly options?: readonly string[];
  readonly multiple: boolean;
  readonly sensitive: boolean;
  readonly integer: boolean;
}
export interface CompletionFlag extends CompletionInput {
  readonly short?: string;
  readonly aliases: readonly string[];
  readonly boolean: boolean;
  /** The flag takes a value only as `--name=value`. */
  readonly attached: boolean;
}

type ConfigDocument = "installation" | "app" | "global";

/** What a resolved command accepts, whichever source declares it. */
export interface CompletionTarget {
  readonly policy: OwnerPolicy;
  readonly flags: readonly CompletionFlag[];
  readonly args: readonly CompletionInput[];
  /** Words past the declared positionals are accepted. */
  readonly acceptsMore: boolean;
  readonly formats: readonly string[];
  /** Which of Lando's flags are known to work here. */
  readonly landoFlags: "all" | "output";
  /** The command acts on the current app, so its service names fit a `service` input. */
  readonly usesAppServices: boolean;
  readonly config?: ConfigDocument;
}

type DeclaredInput = {
  readonly type?: string;
  readonly valueType?: string;
  readonly description?: string;
  readonly options?: readonly string[];
  readonly multiple?: boolean;
  readonly sensitive?: boolean;
};
type DeclaredFlag = DeclaredInput & {
  readonly char?: string;
  readonly aliases?: readonly string[];
  readonly attachedValue?: object;
};

const declaredInput = (name: string, input: DeclaredInput): CompletionInput => ({
  name,
  ...(input.description === undefined ? {} : { description: input.description }),
  ...(input.options === undefined ? {} : { options: input.options }),
  multiple: input.multiple === true,
  sensitive: input.sensitive === true,
  integer: input.valueType === "integer" || input.type === "number",
});

const declaredFlags = (flags: Readonly<Record<string, DeclaredFlag>> = {}): readonly CompletionFlag[] =>
  Object.entries(flags).flatMap(([name, flag]) =>
    // Lando answers these for every command, so they are listed with its own flags.
    UNIVERSAL_FORMAT_FLAG_NAMES.has(name)
      ? []
      : [
          {
            ...declaredInput(name, flag),
            ...(flag.char === undefined ? {} : { short: flag.char }),
            aliases: flag.aliases ?? [],
            boolean: flag.type === "boolean",
            attached: flag.attachedValue !== undefined,
          },
        ],
  );

const declaredArgs = (args: Readonly<Record<string, DeclaredInput>> = {}): readonly CompletionInput[] =>
  Object.entries(args).map(([name, arg]) => declaredInput(name, arg));

const configDocument = (commandId: string): ConfigDocument | undefined => {
  if (/^meta:global:config(?::|$)/u.test(commandId)) return "global";
  if (/^app:config(?::|$)/u.test(commandId)) return "app";
  return commandId === "meta:config" ? "installation" : undefined;
};

const switchFlag = (name: string, description: string, short?: string): CompletionFlag => ({
  name,
  description,
  ...(short === undefined ? {} : { short }),
  aliases: [],
  boolean: true,
  attached: false,
  multiple: false,
  sensitive: false,
  integer: false,
});

export const HELP_TARGET: CompletionTarget = {
  policy: HELP_POLICY,
  flags: [switchFlag("all", "List every command.")],
  args: [],
  acceptsMore: false,
  formats: UNIVERSAL_RESULT_FORMATS,
  landoFlags: "all",
  usesAppServices: false,
};

const builtInTarget = (commandId: string): CompletionTarget | undefined => {
  const meta = BUILT_IN_COMMAND_META_BY_ID[commandId];
  if (meta === undefined || meta.unavailable !== undefined) return undefined;
  const config = configDocument(meta.id);
  return {
    policy: specOwnerPolicy(meta, formatFlagDefsForCommand(meta)),
    flags: declaredFlags(meta.flags),
    args: declaredArgs(meta.args),
    acceptsMore: meta.strict === false,
    formats: commandResultFormats(meta),
    landoFlags: "all",
    usesAppServices: meta.namespace === "app",
    ...(config === undefined ? {} : { config }),
  };
};

const pluginTarget = (commandId: string, inputs: PluginCommandInputs | undefined): CompletionTarget => {
  if (inputs === undefined)
    return {
      policy: nonePolicy(true),
      flags: [],
      args: [],
      acceptsMore: true,
      formats: UNIVERSAL_RESULT_FORMATS,
      landoFlags: "output",
      usesAppServices: false,
    };
  const flags = pluginFlagDefinitions(inputs);
  return {
    policy: specOwnerPolicy({ id: commandId, ...inputs }, flags),
    flags: declaredFlags(flags),
    args: declaredArgs(inputs.args),
    acceptsMore: inputs.strict === false,
    formats: commandResultFormats(inputs),
    landoFlags: "all",
    usesAppServices: true,
  };
};

const toolingInput = (
  input: ToolingInputDeclaration["flags"][number] | ToolingInputDeclaration["args"][number],
): CompletionInput =>
  declaredInput(input.name, {
    ...(input.description === undefined ? {} : { description: input.description }),
    ...("choices" in input && input.choices !== undefined ? { options: input.choices } : {}),
    ...("sensitive" in input ? { sensitive: input.sensitive === true } : {}),
  });

const toolingTarget = (
  entry: Extract<CommandCatalogEntry, { readonly source: "tooling" }>,
): CompletionTarget | undefined => {
  const { availability } = entry;
  switch (availability._tag) {
    case "Disabled":
    case "Unavailable":
      return undefined;
    case "Ready": {
      const { input, wrapper, destructive } = availability;
      const flags = input.flags.map(
        (flag): CompletionFlag => ({
          ...toolingInput(flag),
          ...(flag.alias === undefined ? {} : { short: flag.alias }),
          aliases: [],
          boolean: flag.boolean,
          attached: false,
        }),
      );
      return {
        policy: toolingPolicy(input, {
          ...(wrapper === true ? { wrapper } : {}),
          ...(destructive === true ? { destructive } : {}),
        }),
        flags:
          destructive === true && !flags.some((flag) => flag.name === "yes")
            ? [...flags, switchFlag("yes", "Skip the confirmation prompt.", "y")]
            : flags,
        args: input.args.map(toolingInput),
        acceptsMore: acceptsRawArguments(input),
        formats: UNIVERSAL_RESULT_FORMATS,
        landoFlags: "all",
        usesAppServices: true,
      };
    }
    default:
      return availability satisfies never;
  }
};

/** The inputs of the command a catalog entry names, or undefined when it cannot run. */
export const completionTarget = async (
  entry: CommandCatalogEntry,
  pluginInputs: (commandId: string) => Promise<PluginCommandInputs | undefined>,
): Promise<CompletionTarget | undefined> => {
  switch (entry.source) {
    case "built-in":
      return builtInTarget(entry.id);
    case "plugin":
      return pluginTarget(entry.id, await pluginInputs(entry.id));
    case "tooling":
      return toolingTarget(entry);
    default:
      return entry satisfies never;
  }
};
