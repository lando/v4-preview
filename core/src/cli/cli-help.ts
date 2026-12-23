import { ToolingCompileError } from "@lando/sdk/errors";
import type { ExecutableCommandFlagSpec, ExecutableCommandSpec } from "@lando/sdk/plugins";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import {
  ToolingInputDeclaration,
  ToolingRunSummary,
  type ToolingRunTarget,
  ValidationIssue,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import type { TypeableName } from "./cold-help";
import { argStdioDescription } from "./command-input";
import { type DestructivePolicy, destructiveNotice } from "./destructive-policy";
import type { HelpPage, HelpRow, HelpSection } from "./help-page";
import { commandOwnedLandoFlags, specOwnerPolicy } from "./invocation-parse";
import { LANDO_FLAGS, type LandoFlag, type LandoFlagMatch, landoFlagFooterLabels } from "./lando-flags";
import { PluginCommandDiagnostic } from "./plugin-command-diagnostic";
import {
  type AdvertisedFlagDefinition,
  type OptInResultFormat,
  UNIVERSAL_FORMAT_FLAG_NAMES,
  attachedValueSuffix,
  commandResultFormats,
  formatFlagDefsForCommand,
} from "./spec/format-capabilities";
import type { AttachedFlagValue, CliArgDefinition, CliFlagDefinition, FlagDefinition } from "./spec/metadata";
import { HelpTokenResolution } from "./token-resolution";
import type { ToolingAvailability } from "./tooling-route";

export { HelpTokenResolution } from "./token-resolution";

export const toolingHelpFields = (availability: ToolingAvailability) => {
  switch (availability._tag) {
    case "Ready":
      return {
        input: availability.input,
        ...(availability.runs === undefined ? {} : { runs: availability.runs }),
      };
    case "Disabled":
      return {};
    case "Unavailable":
      return { loadError: availability.diagnostic };
    default:
      return availability satisfies never;
  }
};

const defaultValue = Schema.optionalKey(
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
).annotate({
  description: "Default value when declared.",
});

const inputItemFields = {
  name: Schema.String.annotate({ description: "Declared input name." }),
  description: Schema.optionalKey(Schema.String).annotate({ description: "Help text for this input." }),
  options: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: "Allowed input values." }),
  required: Schema.Boolean.annotate({ description: "Whether the input must be supplied." }),
  multiple: Schema.Boolean.annotate({ description: "Whether the input accepts multiple values." }),
};

export const HelpCommandInput = Schema.Struct({
  flags: Schema.Array(
    Schema.Struct({
      ...inputItemFields,
      type: Schema.Literals(["boolean", "string", "integer", "number"]).annotate({
        description: "Flag value type.",
      }),
      default: defaultValue,
      char: Schema.optionalKey(Schema.String).annotate({
        description: "Single-character short flag spelling.",
      }),
      aliases: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
        description: "Alternate long flag spellings.",
      }),
      attachedValue: Schema.optionalKey(Schema.Struct({ remediation: Schema.String })).annotate({
        description: "When present, the flag takes a nonempty value in the same token after =.",
      }),
      sensitive: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Sensitivity marker shown in help when declared.",
      }),
    }),
  ).annotate({ description: "Command flags in declaration order, excluding universal global flags." }),
  args: Schema.Array(
    Schema.Struct({
      ...inputItemFields,
      default: defaultValue,
      stdio: Schema.optionalKey(Schema.Literals(["stdin", "stdout"])).annotate({
        description: "Payload stream selected by a bare dash argument.",
      }),
    }),
  ).annotate({ description: "Positional arguments in declaration order." }),
}).annotate({
  identifier: "HelpCommandInput",
  description: "Declared inputs for a built-in or plugin command help target.",
});
export type HelpCommandInput = typeof HelpCommandInput.Type;

type HelpFlag = ExecutableCommandFlagSpec &
  Pick<FlagDefinition, "char" | "aliases"> & {
    readonly name?: string;
    readonly sensitive?: boolean;
    readonly attachedValue?: AttachedFlagValue;
  };

export const commandHelpInput = (
  spec: Pick<ExecutableCommandSpec, "args" | "strict"> & {
    readonly flags?: Readonly<Record<string, HelpFlag>>;
  },
  spellings?: Readonly<Record<string, CliFlagDefinition>>,
): HelpCommandInput => ({
  flags: Object.entries(spec.flags ?? {})
    .filter(([name]) => !UNIVERSAL_FORMAT_FLAG_NAMES.has(name))
    .map(([name, flag]) => {
      const char = flag.char ?? spellings?.[name]?.char;
      const type = flag.type !== "boolean" && flag.valueType === "integer" ? "integer" : flag.type;
      return {
        name: flag.name ?? name,
        type: type === "option" ? "string" : type,
        required: flag.required === true,
        multiple: flag.multiple === true,
        ...(flag.description === undefined ? {} : { description: flag.description }),
        ...(flag.options === undefined ? {} : { options: flag.options }),
        ...(flag.default === undefined ? {} : { default: flag.default }),
        ...(char === undefined ? {} : { char }),
        ...(flag.aliases === undefined ? {} : { aliases: flag.aliases }),
        ...(flag.attachedValue === undefined ? {} : { attachedValue: flag.attachedValue }),
        ...(flag.sensitive === undefined ? {} : { sensitive: flag.sensitive }),
      };
    }),
  args: Object.entries(spec.args ?? {}).map(([name, arg], _index, args) => {
    const description = argStdioDescription(arg);
    return {
      name,
      required: arg.required === true,
      multiple: arg.multiple === true || (spec.strict === false && args.length === 1),
      ...(description === undefined ? {} : { description }),
      ...(arg.options === undefined ? {} : { options: arg.options }),
      ...(arg.default === undefined ? {} : { default: arg.default }),
      ...(arg.stdio === undefined ? {} : { stdio: arg.stdio }),
    };
  }),
});

const descriptorFields = {
  canonicalId: Schema.String,
  typeable: Schema.String,
  extras: Schema.Array(Schema.String),
  summary: Schema.String,
  advertisedFormats: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Result formats this command advertises (text, json, yaml plus any opt-in formats).",
  }),
  destructive: Schema.optionalKey(Schema.Boolean).annotate({
    description: "True when the command can delete or overwrite durable state.",
  }),
};

const toolingDiagnostic = Schema.Struct({
  _tag: ToolingCompileError.fields._tag,
  tool: ToolingCompileError.fields.tool,
  source: ToolingCompileError.fields.source,
  message: ToolingCompileError.fields.message,
  remediation: ToolingCompileError.fields.remediation,
  issues: ToolingCompileError.fields.issues,
  omittedIssueCount: ToolingCompileError.fields.omittedIssueCount,
});

const scriptDiagnostic = Schema.Struct({
  _tag: Schema.String,
  message: Schema.String,
  remediation: Schema.optionalKey(Schema.String),
  issues: Schema.Array(ValidationIssue),
  omittedIssueCount: Schema.optionalKey(Schema.Number),
  source: Schema.optionalKey(Schema.Struct({ path: Schema.String, task: Schema.String })),
});

const builtInDescriptor = Schema.Struct({
  ...descriptorFields,
  source: Schema.Literal("built-in"),
  input: Schema.optionalKey(HelpCommandInput),
  examples: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Example invocations declared by the command.",
  }),
});

const toolingDescriptor = Schema.Struct({
  ...descriptorFields,
  source: Schema.Literal("tooling"),
  loadError: Schema.optionalKey(Schema.Union([toolingDiagnostic, scriptDiagnostic, PluginCommandDiagnostic])),
  input: Schema.optionalKey(ToolingInputDeclaration),
  runs: Schema.optionalKey(ToolingRunSummary).annotate({
    description: "Bounded summary of what this task runs.",
  }),
  shadowedBy: Schema.optionalKey(Schema.String).annotate({
    description:
      "Command id that answers this task's canonical id instead. No spelling reaches the task, and typeable is its unreachable canonical id.",
  }),
});

const pluginDescriptor = Schema.Struct({
  ...descriptorFields,
  source: Schema.Literal("plugin"),
  input: Schema.optionalKey(HelpCommandInput),
  plugin: Schema.String,
  provenance: Schema.optionalKey(Schema.Literals(["bundled", "system", "user", "app", "explicit"])),
  implementation: Schema.optionalKey(Schema.Literals(["discovered", "validated"])),
  loadError: Schema.optionalKey(PluginCommandDiagnostic),
});

export const HelpCommandDescriptor = Schema.Union([builtInDescriptor, toolingDescriptor, pluginDescriptor]);

export const HelpLandoFlags = Schema.Struct({
  afterName: Schema.Literals(["until-separator", "command-tail", "none"]).annotate({
    description:
      "Where Lando still reads its own flags after the command name: until-separator (up to the first --), command-tail (up to the command's tail), or none (only before the name).",
  }),
  commandOwned: Schema.Array(Schema.String).annotate({
    description:
      "Lando flag spellings the command reads itself where Lando would otherwise read them; empty when afterName is none, because then every token after the name is the command's.",
  }),
}).annotate({
  identifier: "HelpLandoFlags",
  description: "Placement of Lando's own flags for one help target.",
});

const HelpConfirmation = Schema.Struct({
  asks: Schema.Literals(["always", "when-needed", "mcp-only", "never"]).annotate({
    description:
      "When the command asks: before every run, once it finds something to delete or overwrite, only when an MCP client calls it, or never.",
  }),
  flag: Schema.String.annotate({
    description: "Flag, without dashes, that answers the question or unlocks the destructive part.",
  }),
}).annotate({
  identifier: "HelpConfirmation",
  description: "How a destructive command gets consent.",
});

const targetFields = {
  destructive: Schema.Boolean.annotate({
    description: "Whether the command can delete or overwrite durable state.",
  }),
  confirmation: Schema.optionalKey(HelpConfirmation).annotate({
    description: "How a destructive command gets consent; present only when destructive is true.",
  }),
  landoFlags: HelpLandoFlags,
  resolution: HelpTokenResolution,
};

export const HelpCommandTargetDescriptor = Schema.Union([
  Schema.Struct({ ...builtInDescriptor.fields, ...targetFields }),
  Schema.Struct({ ...toolingDescriptor.fields, ...targetFields }),
  Schema.Struct({ ...pluginDescriptor.fields, ...targetFields }),
]);

const targetText = (target: ToolingRunTarget): string => {
  switch (target.kind) {
    case "host":
      return "on the host";
    case "service":
      return `in ${escapeDiagnosticText(target.name)}`;
    case "flag":
      return `in the service named by --${escapeDiagnosticText(target.flag)}`;
    case "primary":
      return "in the primary service";
    case "dynamic":
      return "in a dynamically selected service";
    default:
      return target satisfies never;
  }
};

export const toolingRunHelp = (runs: ToolingRunSummary): string => {
  switch (runs.kind) {
    case "script":
      return `Runs ${escapeDiagnosticText(runs.path)} on the host.`;
    case "commands": {
      const targets = runs.targets.map(targetText);
      const allInServices = targets.every((target) => target.startsWith("in "));
      const places = allInServices ? targets.map((target) => target.slice(3)) : targets;
      const location =
        places.length < 3 ? places.join(" and ") : `${places.slice(0, -1).join(", ")}, and ${places.at(-1)}`;
      let command = `${runs.steps} commands`;
      if (runs.steps === 1) {
        command = runs.program === undefined ? "a command" : `\`${escapeDiagnosticText(runs.program)}\``;
      }
      return `Runs ${command} ${allInServices ? "in " : ""}${location}.`;
    }
    default:
      return runs satisfies never;
  }
};

const FORMAT_FLAG_LABEL = "--format";
const placementFooter = (
  tail: "none" | "command" | "all",
  command: { readonly advertisedFormats?: ReadonlyArray<OptInResultFormat> },
  name: string,
): string => {
  const labels = landoFlagFooterLabels().map((label) =>
    label === FORMAT_FLAG_LABEL ? `${label} (${commandResultFormats(command).join(", ")})` : label,
  );
  const list = `Global flags (${labels.join(", ")})`;
  switch (tail) {
    case "none":
      return `${list} work anywhere before \`--\`.`;
    case "command":
      return `${list} go before the command to run, which receives everything from there on. For example: \`lando ${name} --format=json <command>\`.`;
    case "all":
      return `${list} go only before the command name. For example: \`lando --format=json ${name} <args...>\`.`;
    default:
      return tail satisfies never;
  }
};

export type CommandHelpSpec = {
  readonly id: string;
  readonly summary: string;
  readonly args?: Readonly<
    Record<
      string,
      CliArgDefinition &
        Pick<CliFlagDefinition, "description" | "options"> & { readonly stdio?: "stdin" | "stdout" }
    >
  >;
  readonly flags?: Readonly<Record<string, AdvertisedFlagDefinition>>;
  readonly examples?: ReadonlyArray<string>;
  readonly usage?: string;
  readonly strict?: boolean;
  readonly tail?: "none" | "command" | "all";
  readonly positionalService?: true;
  readonly rendersTable?: true;
  readonly rendersNdjson?: true;
  readonly advertisedFormats?: ReadonlyArray<OptInResultFormat>;
  readonly unavailable?: { readonly summary: string };
  readonly destructive?: DestructivePolicy;
};

export type CommandHelpOptions = {
  /** One line saying what the typed token runs and why. */
  readonly resolution?: string | undefined;
};

export type ToolingHelpEntry = {
  readonly id: string;
  readonly summary: string;
  readonly hidden?: boolean;
  readonly availability: ToolingAvailability;
  readonly source?: "bun-script";
};

const landoFlag = (spelling: string) => LANDO_FLAGS.find((flag) => flag.spelling === spelling);

const landoFlagUsage = (flag: Pick<LandoFlag, "spelling" | "arity">): string =>
  flag.arity === "value" ? `${flag.spelling}=<value>` : flag.spelling;

const sharedFlagLine = (spellings: ReadonlyArray<string>, name: string): string | undefined => {
  const flags = spellings.flatMap((spelling) => {
    const flag = landoFlag(spelling);
    return flag === undefined || flag.role === "reserved" ? [] : [flag];
  });
  const shared = flags.map((flag) => flag.spelling);
  const [firstFlag] = flags;
  if (firstFlag === undefined) return undefined;
  const first = firstFlag.spelling;
  const example = landoFlagUsage(firstFlag);
  const subject =
    shared.length === 1
      ? `\`${first}\` after \`${name}\` is this command's flag`
      : `${shared.map((spelling) => `\`${spelling}\``).join(", ")} after \`${name}\` are this command's flags`;
  return `${subject}. Put Lando's own before the name, as in \`lando ${example} ${name}\`.`;
};

const sharedFlagHint = (input: ToolingInputDeclaration | undefined, name: string): string | undefined =>
  sharedFlagLine(
    (input?.flags ?? []).flatMap((flag) => [
      `--${flag.name}`,
      ...(flag.alias === undefined ? [] : [`-${flag.alias}`]),
    ]),
    name,
  );

export const selectionOwnershipHint = (match: LandoFlagMatch, taskName: string): string => {
  const { spelling } = match.flag;
  const typed =
    match.value === undefined
      ? spelling
      : match.attached
        ? `${spelling}=${match.value}`
        : `${spelling} ${match.value}`;
  const landoPlacement =
    match.flag.role === "selection"
      ? ` Lando's own \`${spelling}\` also works before the name: \`lando ${landoFlagUsage(match.flag)} ${taskName}\`.`
      : "";
  return `\`${spelling}\` after \`${taskName}\` is read by Lando. To pass it to the command, run \`lando ${taskName} -- ${typed}\`, declare a \`${spelling.replace(/^-+/u, "")}\` flag on the task, or set \`wrapper: true\` if the task wraps one CLI tool.${landoPlacement}`;
};

const helpFlagToken = (
  name: string,
  definition: Omit<AdvertisedFlagDefinition, "description" | "options">,
): string => {
  const attached = attachedValueSuffix(definition);
  const boolean = definition.type === "boolean";
  // Lando has no `--no-<flag>`, so a switch that starts on, or must be answered, needs its false form.
  const choice = boolean && (definition.default === true || definition.required === true);
  const long = `--${definition.name ?? name}${attached}${choice ? "[=true|false]" : ""}`;
  const short = definition.char === undefined ? "" : `, -${definition.char}${attached}`;
  const value =
    boolean || attached !== "" ? "" : definition.valueType === "integer" ? " <integer>" : " <value>";
  return `${long}${short}${value}`;
};

const helpArgToken = (name: string, required: boolean, repeatable = false): string => {
  const label = `${name.toUpperCase()}${repeatable ? "..." : ""}`;
  return required ? `<${label}>` : `[${label}]`;
};

const helpUsage = (name: string, flags: readonly HelpRow[], args: readonly string[]): string =>
  ["lando", name, ...(flags.length === 0 ? [] : ["[flags]"]), ...args].join(" ");

const commandUsage = (
  name: string,
  command: Pick<CommandHelpSpec, "args" | "strict" | "usage">,
  flags: readonly HelpRow[],
): string => {
  if (command.usage !== undefined && command.usage.length > 0) return `lando ${name} ${command.usage}`;
  const definitions = Object.entries(command.args ?? {});
  const repeatable = command.strict === false && definitions.length === 1;
  return helpUsage(
    name,
    flags,
    definitions.map(([argName, definition]) =>
      helpArgToken(argName, definition.required === true, repeatable),
    ),
  );
};

type HelpItemMeta = {
  readonly description?: string | undefined;
  readonly choices?: readonly string[] | undefined;
  readonly default?: string | boolean;
  readonly required?: boolean;
  readonly sensitive?: boolean;
};

const helpItemRow = (term: string, item: HelpItemMeta): HelpRow => {
  const summary = [
    ...(item.description === undefined ? [] : [item.description]),
    ...(item.choices === undefined || item.choices.length === 0 ? [] : [`(${item.choices.join(", ")})`]),
    ...(item.default === undefined ? [] : [`[default: ${String(item.default)}]`]),
    ...(item.required === true ? ["[required]"] : []),
    ...(item.sensitive === true ? ["[sensitive]"] : []),
  ].join(" ");
  return summary === "" ? { term } : { term, summary };
};

const commandFlagRows = (command: CommandHelpSpec): readonly HelpRow[] =>
  Object.entries(formatFlagDefsForCommand(command))
    .filter(([name]) => !UNIVERSAL_FORMAT_FLAG_NAMES.has(name))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, definition]) =>
      helpItemRow(helpFlagToken(name, definition), {
        description: definition.description,
        choices: definition.options,
      }),
    );

const rowSection = (title: string, rows: readonly HelpRow[]): readonly HelpSection[] =>
  rows.length === 0 ? [] : [{ title, rows }];

const aliasSection = (extras: readonly string[]): readonly HelpSection[] =>
  rowSection("ALIASES", extras.length === 0 ? [] : [{ term: extras.join(", ") }]);

const resolutionField = (options: CommandHelpOptions | undefined): Pick<HelpPage, "resolution"> =>
  options?.resolution === undefined ? {} : { resolution: options.resolution };

/** A command's help page; `names` are the spellings that reach it, from the command namespace. */
export const commandHelpPage = (
  spec: CommandHelpSpec,
  names: TypeableName,
  options?: CommandHelpOptions,
): HelpPage => {
  const policy = specOwnerPolicy(spec, formatFlagDefsForCommand(spec));
  const sharedLine = sharedFlagLine(commandOwnedLandoFlags(policy), names.primary);
  const flags = commandFlagRows(spec);
  const args = Object.entries(spec.args ?? {}).map(([name, arg]) =>
    helpItemRow(name, {
      description: argStdioDescription(arg),
      choices: arg.options,
      required: arg.required === true,
    }),
  );
  return {
    summary: spec.summary,
    ...(spec.destructive === undefined ? {} : { destructive: destructiveNotice(spec.destructive) }),
    ...resolutionField(options),
    usage: commandUsage(names.primary, spec, flags),
    sections: [
      ...aliasSection(names.extras),
      ...(spec.unavailable === undefined
        ? []
        : [{ title: "STATUS", intro: spec.unavailable.summary, rows: [] }]),
      ...rowSection("FLAGS", flags),
      ...rowSection("ARGUMENTS", args),
      ...rowSection(
        "EXAMPLES",
        (spec.examples ?? []).map((term) => ({ term })),
      ),
    ],
    footer: [
      placementFooter(policy.tail, spec, names.primary),
      ...(sharedLine === undefined ? [] : [sharedLine]),
    ],
  };
};

export const toolingHelpPage = (
  entry: ToolingHelpEntry,
  options: CommandHelpOptions & { readonly names: TypeableName },
): HelpPage => {
  const availability = entry.availability;
  switch (availability._tag) {
    case "Disabled":
      return { sections: [], footer: [], notices: [`Tooling command ${entry.id} is disabled.`] };
    case "Unavailable":
      return { sections: [], footer: [], notices: [availability.diagnostic.message] };
    case "Ready":
      break;
    default:
      return availability satisfies never;
  }
  const { primary, extras } = options.names;
  const input = availability.input;
  const acceptsRawArguments = input.acceptsArguments && input.flags.length + input.args.length === 0;
  const flags = input.flags.map(({ alias, boolean, ...flag }) =>
    helpItemRow(
      helpFlagToken(flag.name, {
        type: boolean ? "boolean" : "string",
        required: flag.required,
        ...(alias === undefined ? {} : { char: alias }),
        ...(flag.default === undefined ? {} : { default: flag.default }),
      }),
      flag,
    ),
  );
  const sharedFlags = sharedFlagHint(input, primary);
  const rawArgumentsHint = availability.wrapper
    ? `Arguments and flags after \`${primary}\` go to the command. Put Lando's own flags before it, as in \`lando --verbose ${primary}\`. Run \`lando help ${primary}\` to see this page.`
    : entry.source === "bun-script"
      ? `Run \`lando ${primary} -- --help\` to pass --help to the script.`
      : availability.destructive === true
        ? `Run \`lando ${primary} -- --help\` to pass --help to the command.`
        : `Run \`lando ${primary} -- --help\` to pass --help to the command, or set wrapper: true if the task wraps a CLI tool.`;
  return {
    summary: entry.summary,
    ...(availability.destructive === true ? { destructive: destructiveNotice("always") } : {}),
    ...resolutionField(options),
    usage: helpUsage(
      primary,
      flags,
      acceptsRawArguments ? ["[args...]"] : input.args.map((arg) => helpArgToken(arg.name, arg.required)),
    ),
    sections: [
      ...aliasSection(extras),
      ...rowSection("FLAGS", flags),
      ...rowSection(
        "ARGUMENTS",
        input.args.map((arg) => helpItemRow(arg.name, arg)),
      ),
    ],
    footer: [
      ...(availability.runs === undefined ? [] : [toolingRunHelp(availability.runs)]),
      ...(sharedFlags === undefined ? [] : [sharedFlags]),
      ...(acceptsRawArguments ? [rawArgumentsHint] : []),
    ],
  };
};
