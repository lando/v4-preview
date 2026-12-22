import type { BuiltInCommandFacts } from "@lando/engine/commands/ownership";
import {
  assertMcpAllowlistSafe,
  filterMcpDefaultAllowlist,
  isAppConfigMcpUnsafeId,
  isMcpDestructiveCommand,
  isMcpNeverAllowed,
} from "@lando/mcp/allowlist";
import type { McpAppGeneration } from "@lando/mcp/apps";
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
import { nonPromptingYesFlag } from "../../spec/confirmation-flag";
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

const mcpDoctorCommand = (spec: McpCommandSpec): McpCommandSpec => {
  const section = builtInMeta("meta:doctor").flags?.section;
  if (section?.options === undefined)
    throw new Error("Doctor section metadata must declare enumerated choices.");
  return {
    ...spec,
    flags: {
      ...spec.flags,
      section: { ...section, options: section.options.filter((id) => id !== "template-runs") },
    },
  };
};

/**
 * A destructive built-in whose `yes` is the non-prompting acknowledgement
 * never asks on the direct CLI, so MCP asks here instead: `flags.yes` or an
 * elicitation answer confirms, then `yes` is injected for the command body.
 * Prompting built-ins keep their own (sometimes conditional) prompt, and the
 * `allow-disruption` policy commands declare no `yes`, so neither is wrapped.
 * The flag object is shared from the built-in metadata into the spec, so
 * identity is the non-prompting marker.
 */
const confirmNonPromptingDestructive = (spec: McpCommandSpec): McpCommandSpec =>
  isMcpDestructiveCommand(spec) && spec.flags?.yes === nonPromptingYesFlag
    ? {
        ...spec,
        run: Effect.fn("Mcp.runBuiltInCommand")(function* (input) {
          yield* requireConfirmation({
            yes: input.flags.yes === true,
            message: `${spec.summary} Run ${spec.id}?`,
          });
          return yield* spec.run({ ...input, flags: { ...input.flags, yes: true } });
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
    if ((spec.id === "app:start" || spec.id === "app:info") && spec.flags !== undefined) {
      const { web: _web, ...flags } = spec.flags;
      return [{ spec: confirmNonPromptingDestructive({ ...spec, flags }), kind: "command" }];
    }
    if (spec.id === "meta:templates:list") {
      const { "index-url": _indexUrl, ...flags } = spec.flags ?? {};
      return [{ spec: confirmNonPromptingDestructive({ ...spec, flags }), kind: "command" }];
    }
    return [
      {
        spec: confirmNonPromptingDestructive(spec.id === "meta:doctor" ? mcpDoctorCommand(spec) : spec),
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
