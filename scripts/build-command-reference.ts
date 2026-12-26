#!/usr/bin/env bun
/**
 * Emits the command reference from built-in metadata and bundled plugin specs.
 *
 * Universal machine-output flags are injected into every command by the adapter;
 * the page documents them once in the preamble instead of repeating them per command.
 */
import { resolve } from "node:path";
import { commandDescriptorAliases } from "@lando/engine/commands/plugin-command-claims";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { CommandContribution } from "@lando/sdk/schema";
import { Effect } from "effect";
import { BUILT_IN_COMMAND_META, resolveTopLevelAliases } from "../core/src/cli/built-in-command-meta.ts";
import { buildCommandCatalog } from "../core/src/cli/command-catalog.ts";
import { argStdioDescription } from "../core/src/cli/command-input.ts";
import {
  type DestructivePolicy,
  destructiveNotice,
  destructivePolicyOf,
} from "../core/src/cli/destructive-policy.ts";
import { loadPluginSpec } from "../core/src/cli/event-command-target.ts";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../core/src/cli/generated/bundled-command-descriptors.ts";
import { pluginFlagDefinitions } from "../core/src/cli/plugin-flag-definitions.ts";
import {
  type AdvertisedFlagDefinition,
  attachedValueSuffix,
  formatFlagDefsForCommand,
} from "../core/src/cli/spec/format-capabilities.ts";
import { BUNDLED_PLUGIN_MODULES } from "../core/src/plugins/generated/bundled.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const OUTPUT = resolve(REPO_ROOT, "docs/reference/commands.mdx");

// Adapter-injected on every command; documented once in the page preamble.
const UNIVERSAL_FLAGS = new Set(["format", "json"]);

interface ManifestArg {
  readonly options?: readonly string[];
  readonly name?: string;
  readonly description?: string;
  readonly stdio?: "stdin" | "stdout";
}

interface ManifestCommand {
  readonly plugin?: string;
  readonly description?: string;
  readonly hidden?: boolean;
  readonly aliases?: ReadonlyArray<string>;
  readonly args?: Readonly<Record<string, ManifestArg>>;
  readonly flags?: Readonly<Record<string, AdvertisedFlagDefinition>>;
  readonly spec: {
    readonly id: string;
    readonly summary?: string;
    readonly examples?: readonly string[];
    readonly destructive?: DestructivePolicy;
  };
}

const manifestCommands = (): ReadonlyArray<ManifestCommand> =>
  BUILT_IN_COMMAND_META.map((meta) => ({
    spec: meta,
    aliases: resolveTopLevelAliases(meta),
    ...(meta.args === undefined ? {} : { args: meta.args }),
    ...(meta.description === undefined ? {} : { description: meta.description }),
    flags: formatFlagDefsForCommand(meta),
    hidden: meta.hidden === true,
  }));

export const bundledPluginCommands = async (
  modules: ReadonlyArray<LandoPluginModule> = BUNDLED_PLUGIN_MODULES,
): Promise<ReadonlyArray<ManifestCommand>> =>
  Promise.all(
    modules.flatMap((plugin) =>
      (plugin.manifest.contributes?.commands ?? []).map(async (descriptor) => {
        const load = plugin.commands?.get(descriptor.id);
        if (load === undefined) throw new Error(`Missing bundled loader ${descriptor.id}`);
        const spec = await Effect.runPromise(loadPluginSpec(descriptor.id, plugin.name, load, descriptor));
        return {
          spec,
          plugin: plugin.name,
          flags: pluginFlagDefinitions(spec),
          ...(spec.args === undefined ? {} : { args: spec.args }),
        };
      }),
    ),
  );

// Conformance guard: documented universal flags must stay present on public commands.
const assertUniversalFlags = (commands: ReadonlyArray<ManifestCommand>): void => {
  const offenders: Array<string> = [];
  for (const command of commands) {
    if (command.hidden === true) continue;
    const flags = command.flags ?? {};
    const format = flags.format;
    const universal = ["text", "json", "yaml"];
    const hasFormatJson =
      format?.type === "option" && universal.every((value) => (format.options ?? []).includes(value));
    const hasJsonShortcut = flags.json !== undefined;
    if (!hasFormatJson || !hasJsonShortcut) offenders.push(command.spec.id);
  }
  if (offenders.length > 0) {
    throw new Error(
      `Commands missing the universal --format text/json/yaml / --json flags: ${offenders.sort().join(", ")}`,
    );
  }
};

const escapeCell = (value: string): string => value.replace(/\|/g, "\\|").replace(/\n/g, " ").trim();

const summaryOf = (command: ManifestCommand): string => command.spec.summary ?? command.description ?? "";

const renderArgs = (command: ManifestCommand): ReadonlyArray<string> => {
  const args = Object.entries(command.args ?? {}).map(([name, arg]) => ({
    ...arg,
    name: arg.name ?? name,
  }));
  if (args.length === 0) return [];
  const lines = ["", "Arguments:", "", "| Argument | Description |", "| --- | --- |"];
  for (const arg of args.sort((left, right) => left.name.localeCompare(right.name))) {
    const options =
      arg.options !== undefined && arg.options.length > 0
        ? ` (one of ${arg.options.map((option) => `\`${option}\``).join(", ")})`
        : "";
    lines.push(
      `| \`${escapeCell(arg.name)}\` | ${escapeCell(`${argStdioDescription(arg) ?? ""}${options}`)} |`,
    );
  }
  return lines;
};

const flagToken = (flag: AdvertisedFlagDefinition): string => {
  const attached = attachedValueSuffix(flag);
  const long = `--${flag.name ?? ""}${attached}`;
  const short = flag.char !== undefined ? `, -${flag.char}${attached}` : "";
  return `${long}${short}`;
};

const renderFlags = (command: ManifestCommand): ReadonlyArray<string> => {
  const flags = Object.entries(command.flags ?? {})
    .map(([name, flag]) => ({ ...flag, name: flag.name ?? name }))
    .filter((flag) => !UNIVERSAL_FLAGS.has(flag.name))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (flags.length === 0) return [];
  const lines = ["", "Flags:", "", "| Flag | Description |", "| --- | --- |"];
  for (const flag of flags) {
    const options =
      flag.options !== undefined && flag.options.length > 0
        ? ` (one of ${flag.options.map((option) => `\`${option}\``).join(", ")})`
        : "";
    lines.push(
      `| \`${escapeCell(flagToken(flag))}\` | ${escapeCell(`${flag.description ?? ""}${options}`)} |`,
    );
  }
  return lines;
};

const renderCommand = (command: ManifestCommand): string => {
  const lines: Array<string> = [`## \`lando ${command.spec.id}\``, ""];
  const summary = summaryOf(command);
  if (summary.length > 0) lines.push(summary, "");
  if (command.spec.destructive !== undefined) lines.push(destructiveNotice(command.spec.destructive), "");
  if (command.plugin !== undefined) lines.push(`Provided by \`${command.plugin}\`.`);
  const aliases = (command.aliases ?? []).filter((alias) => alias.length > 0);
  if (aliases.length > 0) {
    lines.push(`Aliases: ${aliases.map((alias) => `\`lando ${alias}\``).join(", ")}`);
  }
  lines.push(...renderArgs(command));
  lines.push(...renderFlags(command));
  const examples = command.spec.examples ?? [];
  if (examples.length > 0) lines.push("", "Examples:", "", ...examples.map((example) => `- \`${example}\``));
  return `${lines.join("\n").trimEnd()}\n`;
};

const renderPage = (plugins: ReadonlyArray<ManifestCommand> = []): string => {
  const commands = [...manifestCommands(), ...plugins]
    .filter((command) => command.hidden !== true)
    .sort((left, right) => left.spec.id.localeCompare(right.spec.id));
  assertUniversalFlags(commands);

  const header = [
    "---",
    "title: Command Reference",
    "description: Generated reference for built-in and bundled plugin Lando commands and their flags.",
    "---",
    "",
    "{/* GENERATED FILE — do not hand-edit. Regenerate via `bun run codegen:command-reference`. */}",
    "",
    "# Command Reference",
    "",
    "Find built-in and bundled plugin commands, aliases, arguments, and flags below.",
    "Optional plugins document their own commands. Hidden and internal commands are",
    "omitted. This page is generated from command metadata.",
    "",
    "## Machine-readable output",
    "",
    "Every command accepts `--format text`, `--format json`, and `--format yaml`.",
    "The equals forms, such as `--format=json`, work too. Text is the default.",
    "Commands that stream output, such as `lando exec` and `lando logs`, also accept",
    "`--format ndjson`: the same newline-delimited frames `--format json` emits.",
    "`lando doctor` accepts it for its per-check report. List commands accept",
    "`--format table`. Check `lando <command> --help` for the formats a command supports.",
    "",
    "These flags always work before the command name: `lando --format=json info`.",
    "Put them there for a command that hands the rest of the line to another",
    "program, such as `lando exec`, `lando ssh`, `lando run`, `lando bun`,",
    "`lando x`, and wrapper tasks like `lando composer`. Once that program's",
    "arguments start, a flag such as `--format=json` belongs to it.",
    "",
    "Use `--format=json` or `-j` to run a command and read its result as JSON.",
    "Bare `--json` instead lists selectable result keys without running the command",
    "body. Use `--json=key` to run the command and select a key inside `result`.",
    "Replace `key` with a name from that list. `--jq` applies a jq expression to the",
    "redacted result envelope and prints only the expression's output.",
    "",
    "Non-streaming JSON results use a `CommandResultEnvelope`: `ok: true` carries",
    "the typed `result`; `ok: false` carries the tagged `error`. The command's exit",
    "code is preserved. Streaming commands emit JSON frames and finish with a",
    "result frame. With `--jq` or `--json=key`, they skip the event and data frames",
    "and write only the jq output or projected envelope.",
    "",
    "YAML normally emits the same result envelope as one document, including for",
    "streaming commands. Commands that export a product document, such as the",
    "Landofile view, can emit that document instead on success. See",
    "[Script Lando with JSON](../guides/scripting-with-json.mdx) for document",
    "exceptions, projections, streaming results, and error handling.",
    "",
    "Results are redacted before emission. Scripts should consume the structured",
    "result rather than parse human-readable tables. Universal `--format` and",
    "`--json` flags are documented here instead of repeated in each flag table.",
    "",
    "## Confirmation",
    "",
    "A command that can delete or overwrite something says so below, and says when it",
    "asks. Pass `--yes` (`-y`) to answer in advance. Lando cannot ask when there is no",
    "terminal, in CI, or with `--format=json`, so there the command fails with",
    "`CommandConfirmationError` and changes nothing until you add `--yes`. The error",
    "names the command and the flag to add.",
    "",
    "Some commands remove only what you can easily recreate and run without asking.",
    "They accept `--yes` too. An MCP client is asked before every one of them.",
    "",
    "## Default service",
    "",
    "`lando exec` and `lando ssh` use the app's [primary service](../guides/landofile/your-landofile.mdx#choose-the-default-service)",
    "when you omit `--service`. In a scratch app, `lando run` and `--mount-cwd`",
    "use the same primary. If there is no primary, pass `--service` to `lando run`",
    "or set top-level `primary:` in the Landofile. `--mount-cwd` requires a primary.",
    "",
    "## Commands",
    "",
  ].join("\n");

  return `${header}\n${commands.map(renderCommand).join("\n")}`;
};

const policyField = (descriptor: Pick<CommandContribution, "destructive">) => {
  const destructive = destructivePolicyOf(descriptor.destructive);
  return destructive === undefined ? {} : { destructive };
};

const main = async (): Promise<void> => {
  const catalog = buildCommandCatalog(
    BUNDLED_COMMAND_DESCRIPTORS.map((descriptor) => ({
      id: descriptor.id,
      summary: descriptor.summary,
      pluginName: descriptor.pluginName,
      source: "bundled",
      descriptor,
    })),
  );
  const plugins = BUNDLED_COMMAND_DESCRIPTORS.filter(
    (descriptor) => catalog.resolve(descriptor.id)?.source === "plugin",
  ).map((descriptor) => ({
    spec: { id: descriptor.id, summary: descriptor.summary, ...policyField(descriptor) },
    plugin: descriptor.pluginName,
    hidden: descriptor.hidden === true,
    aliases: commandDescriptorAliases(descriptor),
    flags: pluginFlagDefinitions(descriptor),
    args: descriptor.args,
  }));
  await Bun.write(OUTPUT, renderPage(plugins));
  console.log(`[build-command-reference] wrote ${OUTPUT}`);
};

if (import.meta.main) await main();

export { assertUniversalFlags, renderPage };
