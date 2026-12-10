import { isMcpEntryAuthorized, isMcpToolingAuthorized, makeMcpAllowPolicy } from "@lando/mcp/catalog";
import { MCP_DEFAULT_ALLOWLIST } from "@lando/mcp/generated-allowlist";
import { boundDiagnostics, pluginDiagnostics } from "@lando/mcp/service";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { Effect, Option } from "effect";
import { CliInvocation } from "../../../runtime/invocation-context";
import { publishDiagnosticSummary } from "../../diagnostic-publication";
import { buildMcpListResult } from "./mcp-list";
import {
  MCP_BUILT_IN_COMMAND_FACTS,
  type McpCommandRegistry,
  type ResolvedMcpOptions,
  defaultIdsOf,
  pendingAllowanceDiagnostics,
} from "./mcp-registry";

export const listMcpCatalog = Effect.fnUntraced(function* (
  registry: McpCommandRegistry,
  options: ResolvedMcpOptions,
  pending: readonly string[],
) {
  const redaction = yield* Effect.serviceOption(RedactionService);
  const sourceEnv = (yield* CliInvocation).env;
  const redactor = Option.isSome(redaction)
    ? yield* redaction.value.forProfile("secrets", { sourceEnv })
    : createStandaloneRedactor("secrets", { sourceEnv });
  const policy = makeMcpAllowPolicy({
    defaults: MCP_DEFAULT_ALLOWLIST,
    allow: options.allow,
    deny: options.deny,
  });
  const toolingIds = new Set(
    options.tooling
      ? [
          ...(registry.toolingEntries ?? []).map((entry) => entry.spec.id),
          ...(registry.toolingUnavailable ?? []).map((entry) => entry.commandId),
          ...(registry.toolingClaims ?? []),
        ]
      : [],
  );
  const diagnostics = boundDiagnostics(
    0,
    [
      ...(registry.generation === undefined
        ? []
        : pluginDiagnostics(registry.generation, policy).filter(
            (record) => !toolingIds.has(record.commandId),
          )),
      ...(options.tooling ? (registry.toolingUnavailable ?? []) : []).filter((record) =>
        isMcpToolingAuthorized(policy, record.commandId),
      ),
    ],
    redactor,
  );
  return buildMcpListResult({
    builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
    toolingClaims: [...toolingIds],
    defaultAllowlist: defaultIdsOf(registry),
    commandEntries: registry.commandEntries.filter(
      (entry) => entry.plugin === undefined || isMcpEntryAuthorized(policy, entry),
    ),
    ...(registry.toolingEntries === undefined ? {} : { toolingEntries: registry.toolingEntries }),
    allow: options.allow,
    deny: options.deny,
    tooling: options.tooling,
    diagnostics: [
      ...(registry.generation === undefined
        ? (registry.diagnostics ?? []).map((record) => publishDiagnosticSummary(record, redactor))
        : []),
      ...diagnostics.diagnostics,
      ...pendingAllowanceDiagnostics(
        pending.filter((id) => !policy.deny.has(id)),
        redactor,
      ),
    ],
    omittedDiagnosticCount: diagnostics.omittedDiagnosticCount,
  });
});
