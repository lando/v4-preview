import type { BuiltInCommandFacts } from "@lando/engine/commands/ownership";
import {
  assertMcpAllowlistSafe,
  filterMcpDefaultAllowlist,
  isAppConfigMcpUnsafeId,
  isMcpNeverAllowed,
} from "@lando/mcp/allowlist";
import type { McpAppGeneration } from "@lando/mcp/apps";
import { type McpAllowPolicy, makeMcpAllowPolicy } from "@lando/mcp/catalog";
import { MCP_DEFAULT_ALLOWLIST } from "@lando/mcp/generated-allowlist";
import type { McpCommandEntry, McpCommandSpec } from "@lando/mcp/registry";
import type { McpDiagnostic } from "@lando/mcp/service";
import { McpToolInputError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { Redactor } from "@lando/sdk/secrets";
import { Effect } from "effect";
import { BUILT_IN_COMMAND_FACTS } from "../../built-in-command-facts";
import { builtInMeta } from "../../built-in-command-meta";
import { appConfigMcpSpecs } from "../../command-specs/app-config";
import { templateMcpSpecs } from "../../command-specs/templates";
import type { PluginCommandDiagnostic } from "../../plugin-command-diagnostic";
import { requireConfirmation } from "../../require-confirmation";
import type { LandoCommandSpec } from "../../spec/command-spec";
import { Args } from "../../spec/metadata";
import { toolingCatalogFromCache } from "./mcp-tooling-catalog";

/**
 * The built-in ownership facts every MCP surface decides with: the dispatcher's built-in ids and
 * aliases, plus the MCP-only read views that replace `app:config`.
 */
export const MCP_BUILT_IN_COMMAND_FACTS: BuiltInCommandFacts = {
  ...BUILT_IN_COMMAND_FACTS,
  ids: [...BUILT_IN_COMMAND_FACTS.ids, ...appConfigMcpSpecs.map((spec) => spec.id)],
};

export interface McpCommandRegistry {
  readonly commandEntries: ReadonlyArray<Extract<McpCommandEntry, { readonly kind: "command" }>>;
  readonly toolingEntries?: ReadonlyArray<Extract<McpCommandEntry, { readonly kind: "tooling" }>> | undefined;
  readonly diagnostics?: readonly PluginCommandDiagnostic[];
  readonly toolingUnavailable?: readonly McpDiagnostic[];
  /** Every task id the app's index holds, including internal and disabled ones. */
  readonly toolingClaims?: readonly string[];
  readonly generation?: McpAppGeneration;
}

export interface ResolvedMcpOptions {
  readonly allow: ReadonlyArray<string>;
  readonly deny: ReadonlyArray<string>;
  readonly tooling: boolean;
  readonly maxConcurrent?: number | undefined;
}

/** The one authorization a session projects plugin owners, lists tools, and admits calls with. */
export const mcpAllowPolicyOf = (options: Pick<ResolvedMcpOptions, "allow" | "deny">): McpAllowPolicy =>
  makeMcpAllowPolicy({ defaults: MCP_DEFAULT_ALLOWLIST, allow: options.allow, deny: options.deny });

const mcpDoctorCommand = (spec: McpCommandSpec): McpCommandSpec => {
  const section = builtInMeta("meta:doctor").flags?.section;
  if (section?.options === undefined)
    throw new Error("Doctor section metadata must declare enumerated choices.");
  return {
    ...spec,
    flags: {
      ...spec.flags,
      section: { ...section, options: section.options.filter((id) => id !== "template-consents") },
    },
  };
};

/** Flags only the direct CLI offers; the MCP tool neither lists nor accepts them. */
const CLI_ONLY_FLAGS: ReadonlyMap<string, readonly string[]> = new Map([
  // Going back to a restore point replaces a database's data, and the flag answers its question.
  ["app:start", ["web", "restore-point"]],
  ["app:restart", ["restore-point"]],
  ["app:rebuild", ["restore-point"]],
  ["app:info", ["web"]],
  // Drops cached entries, while the listing itself is offered to clients as a read.
  ["apps:list", ["prune"]],
  ["app:config:upgrade", ["dry-run", "local", "dismiss"]],
  ["meta:config", ["value-file"]],
  ["meta:global:config", ["value-file"]],
  ["meta:global:config:set", ["value-file"]],
  ["meta:templates:list", ["index-url"]],
]);

const withoutCliOnlyFlags = (spec: McpCommandSpec): McpCommandSpec => {
  const hidden = CLI_ONLY_FLAGS.get(spec.id);
  if (hidden === undefined || spec.flags === undefined) return spec;
  const flags = Object.fromEntries(Object.entries(spec.flags).filter(([name]) => !hidden.includes(name)));
  if (!hidden.includes("value-file")) return { ...spec, flags };

  const dedicatedSet = spec.id === "meta:global:config:set";
  return {
    ...spec,
    flags,
    args: {
      ...spec.args,
      value: Args.string({
        description: dedicatedSet ? "Value to set." : "Value for set.",
        required: dedicatedSet,
      }),
    },
  };
};

/**
 * An `mcp-only` command never asks on the direct CLI, so MCP asks here. Every other policy is the
 * command's own to honor: it asks through the call's `ConfirmationPrompt`, or its flag unlocks it.
 */
const confirmMcpOnly = (spec: McpCommandSpec): McpCommandSpec =>
  spec.destructive === "mcp-only"
    ? {
        ...spec,
        run: Effect.fn("Mcp.runBuiltInCommand")(function* (input) {
          yield* requireConfirmation({
            commandId: spec.id,
            yes: input.flags.yes === true,
            message: `${spec.summary} Run ${spec.id}?`,
          });
          return yield* spec.run(input);
        }),
      }
    : spec;

export const mcpRegistryFromBuiltIns = (
  entries: ReadonlyArray<{ readonly spec: McpCommandSpec }>,
): McpCommandRegistry => ({
  commandEntries: entries.flatMap<Extract<McpCommandEntry, { readonly kind: "command" }>>(({ spec }) => {
    if (isMcpNeverAllowed(spec.id)) return [];
    assertMcpAllowlistSafe(spec);
    if (isAppConfigMcpUnsafeId(spec.id) && spec.id !== "app:config") return [];
    if (spec.id === "app:config")
      return appConfigMcpSpecs.map((spec: LandoCommandSpec) => ({ spec, kind: "command" as const }));
    const templateSpec = templateMcpSpecs.find((candidate) => candidate.id === spec.id);
    if (templateSpec !== undefined) return [{ spec: templateSpec, kind: "command" as const }];
    return [
      {
        spec: confirmMcpOnly(spec.id === "meta:doctor" ? mcpDoctorCommand(spec) : withoutCliOnlyFlags(spec)),
        kind: "command",
      },
    ];
  }),
});

export const mcpRegistryWithToolingEntries = (
  registry: McpCommandRegistry,
  commands: Parameters<typeof toolingCatalogFromCache>[1],
): McpCommandRegistry => {
  const catalog = toolingCatalogFromCache("projection", commands);
  return {
    ...registry,
    toolingEntries: catalog.entries,
    toolingUnavailable: catalog.unavailable,
    toolingClaims: catalog.claims,
  };
};

export const knownIdsOf = (registry: McpCommandRegistry): ReadonlySet<string> =>
  new Set([
    ...registry.commandEntries.map((entry) => entry.spec.id),
    ...(registry.toolingEntries ?? []).map((entry) => entry.spec.id),
    ...(registry.toolingUnavailable ?? []).map((entry) => entry.commandId),
    ...(registry.generation?.commands.keys() ?? []),
  ]);

export const defaultIdsOf = (registry: McpCommandRegistry): readonly string[] =>
  filterMcpDefaultAllowlist(MCP_DEFAULT_ALLOWLIST, registry.commandEntries);

/** Plugin command contribution id shape; only a plugin command can satisfy a pending allowance. */
const CANONICAL_COMMAND_ID = /^[a-z][a-z0-9-]*(:[a-z][a-z0-9-]*)+$/u;

/**
 * Validate session allowances. Malformed and never-allowed ids are rejected; a well-formed id
 * that matches no command yet is a pending allowance (returned), which becomes a tool once a
 * discovered app selects an eligible owner for it.
 */
export const validateMcpAllowlistIds = (
  options: ResolvedMcpOptions,
  knownIds: ReadonlySet<string>,
): Effect.Effect<ReadonlyArray<string>, McpToolInputError> => {
  const pending: string[] = [];
  for (const id of options.allow) {
    if (isMcpNeverAllowed(id))
      return Effect.fail(
        new McpToolInputError({
          message: `Command id "${id}" in mcp.allow can never be exposed through MCP.`,
          toolId: id,
          path: "flags.allow",
          remediation: `Remove ${id} from mcp.allow/--allow and run \`lando ${id}\` interactively from a terminal.`,
        }),
      );
    if (isAppConfigMcpUnsafeId(id))
      return Effect.fail(
        new McpToolInputError({
          message: `Command id "${id}" in mcp.allow is not an MCP tool; app configuration is exposed read-only.`,
          toolId: id,
          path: "flags.allow",
          remediation: `Remove ${id} from mcp.allow/--allow; use the app:config:get or app:config:view tools instead.`,
        }),
      );
    if (knownIds.has(id)) continue;
    if (!CANONICAL_COMMAND_ID.test(id))
      return Effect.fail(
        new McpToolInputError({
          message: `Command id "${id}" in mcp.allow is not a canonical Lando command id.`,
          toolId: id,
          path: "flags.allow",
          remediation:
            "Use a canonical colon-separated id such as `app:info`; run `lando mcp --list` to see available ids.",
        }),
      );
    if (!pending.includes(id)) pending.push(id);
  }
  return Effect.succeed(pending);
};

/** Structured `--list` diagnostics for allowances no selected command satisfies yet. */
export const pendingAllowanceDiagnostics = (
  pending: ReadonlyArray<string>,
  redactor: Redactor,
): ReadonlyArray<PluginCommandDiagnostic> =>
  pending.map((id) => ({
    _tag: "McpPendingAllowance",
    message: escapeDiagnosticText(
      redactor.redactString(`Allowed id ${id} matches no command for this app yet; it stays pending.`),
    ),
    remediation: escapeDiagnosticText(
      redactor.redactString(
        `Call a tool with appPath set to an app whose plugin defines ${id} to expose it, or remove it from mcp.allow/--allow.`,
      ),
    ),
  }));
