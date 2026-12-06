import { resolveCommandNamespace } from "@lando/engine/commands/ownership";
import type {
  GraphCommandCandidate,
  PluginContributionGraphShape,
} from "@lando/engine/plugins/contribution-graph";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { assertMcpAllowlistSafe, isMcpDestructiveCommand, isMcpNeverAllowed } from "@lando/mcp/allowlist";
import type { McpGenerationCommand } from "@lando/mcp/apps";
import type { McpRunInput } from "@lando/mcp/dispatch";
import type { McpCommandEntry, McpCommandSpec } from "@lando/mcp/registry";
import { RedactionService } from "@lando/redaction/service";
import { McpAllowlistConflictError } from "@lando/sdk/errors";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import type { Redactor } from "@lando/sdk/secrets";
import { DeprecationService } from "@lando/sdk/services";
import { DateTime, Effect, Option, Schema } from "effect";
import { CliInvocation } from "../../../runtime/invocation-context";
import { BUILT_IN_COMMAND_FACTS } from "../../built-in-command-facts";
import { escapeDiagnosticText } from "../../diagnostic-text";
import { validateEventCommandInput } from "../../event-command-input";
import { type ResolvedPluginCommandSpec, loadPluginSpec } from "../../event-command-target";
import { UNIVERSAL_FORMAT_FLAG_NAMES } from "../../format-flag-metadata";
import type { PluginCommandDiagnostic } from "../../plugin-command-catalog";
import { requireConfirmation } from "../../require-confirmation";
import type { McpCommandRegistry } from "./mcp-registry";

/**
 * A plugin's declared `format` and `json` flags receive only the CLI dispatcher's result format,
 * never a caller value, so they are not tool input: an MCP call always returns the JSON envelope.
 */
const toolInputFlags = (flags: ExecutableCommandSpec["flags"]): ExecutableCommandSpec["flags"] =>
  flags === undefined
    ? undefined
    : Object.fromEntries(Object.entries(flags).filter(([name]) => !UNIVERSAL_FORMAT_FLAG_NAMES.has(name)));

/** A call through MCP names the command by its canonical id, so only that id's own notice applies. */
const recordDeprecatedCommand = Effect.fnUntraced(function* (candidate: GraphCommandCandidate) {
  const notice = candidate.descriptor.deprecated;
  if (notice === undefined) return;
  const deprecations = yield* Effect.serviceOption(DeprecationService);
  if (Option.isNone(deprecations)) return;
  yield* deprecations.value.use({
    kind: "command",
    id: candidate.id,
    notice,
    timestamp: yield* DateTime.now,
  });
});

const pluginSpec = (candidate: GraphCommandCandidate, spec: ResolvedPluginCommandSpec): McpCommandSpec => {
  const { completion, flags, ...command } = spec;
  const inputFlags = toolInputFlags(flags);
  return {
    ...command,
    ...(inputFlags === undefined ? {} : { flags: inputFlags }),
    mcpAllowed: candidate.descriptor.mcpAllowed === true,
    bindInput: Effect.fn("Mcp.bindPluginInput")(function* (input: McpRunInput) {
      const bound = yield* validateEventCommandInput(spec, {
        flags: input.flags,
        args: input.args,
        raw: input.argv,
      });
      return { ...input, ...bound, interaction: "non-interactive" as const };
    }),
    run: Effect.fn("Mcp.runPluginCommand")(function* (input: McpRunInput) {
      yield* recordDeprecatedCommand(candidate);
      const destructive = isMcpDestructiveCommand(spec);
      if (destructive) {
        yield* requireConfirmation({ yes: input.flags.yes === true, message: `Run ${spec.id}?` });
      }
      // Accepted general confirmation answers the plugin's own `yes` prompt; protected-target
      // typed confirmation stays the plugin's to collect.
      const pluginInput = {
        ...input,
        ...(destructive && spec.flags?.yes !== undefined ? { flags: { ...input.flags, yes: true } } : {}),
        parsedArgv: input.parsedArgv ?? [],
        interaction: "non-interactive" as const,
      };
      return yield* spec.run(pluginInput);
    }),
    ...(completion === undefined
      ? {}
      : {
          completion: (value: unknown, input: McpRunInput) =>
            completion(value, {
              ...input,
              parsedArgv: input.parsedArgv ?? [],
            }),
        }),
  };
};

const isTaggedDiagnostic = Schema.is(
  Schema.Struct({
    _tag: Schema.String,
    message: Schema.String,
    remediation: Schema.optionalKey(Schema.String),
  }),
);

/** A redacted, escaped, bounded diagnostic for a plugin failure or MCP policy refusal. */
export const mcpPluginDiagnostic = (error: unknown, redactor: Redactor): PluginCommandDiagnostic => {
  const tagged = isTaggedDiagnostic(error);
  const bounded = (text: string) => {
    let result = "";
    for (const character of escapeDiagnosticText(redactor.redactString(text))) {
      if (Buffer.byteLength(result + character) > 1024) break;
      result += character;
    }
    return result;
  };
  return {
    _tag: tagged ? error._tag : "PluginLoadError",
    message: bounded(tagged ? error.message : String(error)),
    ...(tagged && error.remediation !== undefined ? { remediation: bounded(error.remediation) } : {}),
  };
};

export interface McpPluginProjection {
  /** Every selected plugin command id MCP can reach, with its owner or that owner's load failure. */
  readonly commands: ReadonlyMap<string, McpGenerationCommand>;
  readonly diagnostics: ReadonlyArray<PluginCommandDiagnostic>;
}

/** Project one selected owner: its MCP entry, or that owner's own load failure. */
const projectCandidate = Effect.fnUntraced(function* (candidate: GraphCommandCandidate, redactor: Redactor) {
  const diagnostics: PluginCommandDiagnostic[] = [];
  const loaded = yield* Effect.result(
    loadPluginSpec(candidate.id, candidate.pluginName, candidate.load, candidate.descriptor),
  );
  if (loaded._tag === "Failure") {
    const diagnostic = mcpPluginDiagnostic(loaded.failure, redactor);
    diagnostics.push(diagnostic);
    const command: McpGenerationCommand = {
      _tag: "Failed",
      commandId: candidate.id,
      error: loaded.failure,
      owner: {
        kind: "command",
        spec: candidate.descriptor,
        plugin: {
          name: candidate.pluginName,
          source: candidate.source === "bundled" ? "bundled" : "external",
          provenance: candidate.source,
        },
      },
      diagnostic,
    };
    return { command, diagnostics };
  }
  const spec = pluginSpec(candidate, loaded.success);
  const policy = yield* Effect.result(
    Effect.try({ try: () => assertMcpAllowlistSafe(spec), catch: (error) => error }),
  );
  if (policy._tag === "Failure") diagnostics.push(mcpPluginDiagnostic(policy.failure, redactor));
  const command: McpGenerationCommand = {
    _tag: "Eligible",
    diagnostics,
    entry: {
      kind: "command",
      spec,
      plugin: {
        name: candidate.pluginName,
        source: candidate.source === "bundled" ? "bundled" : "external",
        provenance: candidate.source,
      },
    },
  };
  return { command, diagnostics };
});

/**
 * Project a contribution graph's selected plugin commands for MCP. Each id keeps exactly the
 * owner the graph selected: a load failure stays that owner's failure instead of exposing a
 * shadowed owner, and never-allowed ids are refused outright, reported only when the owner
 * self-allows one. A plugin id a built-in owns, as its id or its alias, is never projected.
 */
export const projectMcpPluginCommands = Effect.fn("Mcp.projectPluginCommands")(function* (
  graph: PluginContributionGraphShape,
  redactor: Redactor,
) {
  const diagnostics = (graph.diagnostics ?? []).map((diagnostic) =>
    mcpPluginDiagnostic(diagnostic, redactor),
  );
  const namespace = resolveCommandNamespace({
    builtIns: BUILT_IN_COMMAND_FACTS,
    plugins: graph.commands.map((candidate) => ({
      id: candidate.id,
      pluginName: candidate.pluginName,
      provenance: candidate.source,
      aliases: [],
    })),
  });
  const commands = new Map<string, McpGenerationCommand>();
  for (const candidate of graph.commands) {
    if (namespace.command("plugin", candidate.id)?.shadowedBy?.source === "built-in") continue;
    if (commands.has(candidate.id)) continue;
    if (candidate.descriptor.hidden === true) continue;
    if (isMcpNeverAllowed(candidate.id)) {
      if (candidate.descriptor.mcpAllowed === true) {
        diagnostics.push(
          mcpPluginDiagnostic(
            new McpAllowlistConflictError({
              message: `Plugin command ${candidate.id} (${candidate.pluginName}) can never be exposed through MCP.`,
              commandId: candidate.id,
              remediation: `Run \`lando ${candidate.id}\` interactively from a terminal; MCP and --allow cannot expose it.`,
            }),
            redactor,
          ),
        );
      }
      continue;
    }
    const projected = yield* projectCandidate(candidate, redactor);
    diagnostics.push(...projected.diagnostics);
    commands.set(candidate.id, projected.command);
  }
  return { commands, diagnostics } satisfies McpPluginProjection;
});

/**
 * Retry each failed owner's projection against the same selected owner. A fix the generation's
 * fingerprint cannot see (a lazily imported command module) takes effect without a rebuild; an
 * owner that still fails keeps its failure, and no other owner is ever promoted.
 */
export const retryFailedMcpPluginCommands = Effect.fn("Mcp.retryFailedPluginCommands")(function* (
  graph: PluginContributionGraphShape,
  commands: ReadonlyMap<string, McpGenerationCommand>,
  redactor: Redactor,
) {
  let next: Map<string, McpGenerationCommand> | undefined;
  for (const command of commands.values()) {
    if (command._tag !== "Failed") continue;
    const candidate = graph.commands.find((owner) => owner.id === command.commandId);
    if (candidate === undefined) continue;
    const projected = yield* projectCandidate(candidate, redactor);
    if (
      projected.command._tag === "Failed" &&
      JSON.stringify(projected.command.diagnostic) === JSON.stringify(command.diagnostic)
    )
      continue;
    next ??= new Map(commands);
    next.set(command.commandId, projected.command);
  }
  return next;
});

/** Eligible owners of a projection, in selection order. */
export const eligibleMcpEntries = (
  projection: McpPluginProjection,
): ReadonlyArray<Extract<McpCommandEntry, { readonly kind: "command" }>> =>
  [...projection.commands.values()].flatMap((command) =>
    command._tag === "Eligible" ? [command.entry] : [],
  );

/** Add the contribution graph in context (if any) to a built-in registry, for `--list` and tests. */
export const mcpRegistryWithPlugins = Effect.fn("Mcp.resolvePluginRegistry")(function* (
  registry: McpCommandRegistry,
) {
  const available = yield* Effect.serviceOption(PluginContributionGraph);
  if (Option.isNone(available)) return registry;
  const redaction = yield* RedactionService;
  const redactor = yield* redaction.forProfile("secrets", { sourceEnv: (yield* CliInvocation).env });
  const projection = yield* projectMcpPluginCommands(available.value, redactor);
  return {
    ...registry,
    commandEntries: [...registry.commandEntries, ...eligibleMcpEntries(projection)],
    diagnostics: [...(registry.diagnostics ?? []), ...projection.diagnostics],
  };
});
