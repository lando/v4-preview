import type { BuiltInCommandFacts } from "@lando/engine/commands/ownership";
import { computeEffectiveAllowlist, selectMcpOwners } from "@lando/mcp/catalog";
import type { McpCommandEntry } from "@lando/mcp/registry";
import { McpDiagnostic } from "@lando/mcp/service";
import { type UiDocument, uiList, uiRows, uiSection } from "@lando/sdk/ui";
import { Schema } from "effect";
import type { DestructivePolicy } from "../../destructive-policy";
import { type RenderContext, renderUiResult } from "../../renderer-boundary";
import { countFooter } from "../panel-counts";

export const McpListToolSchema = Schema.Struct({
  id: Schema.String,
  summary: Schema.String,
  source: Schema.String,
  plugin: Schema.optionalKey(
    Schema.Struct({
      name: Schema.String,
      /** Authorization class: only bundled contributions inherit default allowance. */
      source: Schema.Literals(["bundled", "external"]),
      /** Discovery tier the selected plugin contribution came from. */
      provenance: Schema.optionalKey(Schema.Literals(["bundled", "system", "user", "app", "explicit"])),
    }),
  ),
  destructive: Schema.optionalKey(Schema.Boolean),
});

export const McpListResultSchema = Schema.Struct({
  tools: Schema.Array(McpListToolSchema),
  diagnostics: Schema.Array(
    Schema.Struct({
      ...McpDiagnostic.fields,
      commandId: Schema.optionalKey(Schema.String),
      kind: Schema.optionalKey(Schema.Literals(["tooling", "plugin"])),
    }),
  ),
  omittedDiagnosticCount: Schema.optionalKey(Schema.Number),
});

export type McpListTool = typeof McpListToolSchema.Type;
export type McpListResult = typeof McpListResultSchema.Type;

interface McpListEntrySpec {
  readonly id: string;
  readonly summary: string;
  readonly description?: string | undefined;
  readonly destructive?: DestructivePolicy | undefined;
}

interface McpListEntry {
  readonly spec: McpListEntrySpec;
  readonly plugin?: McpCommandEntry["plugin"];
}

export interface BuildMcpListResultInput {
  /** The host dispatcher's built-in ids and aliases. */
  readonly builtInCommands: BuiltInCommandFacts;
  /** Every task id the app's index holds, including internal and disabled ones; read only with `tooling`. */
  readonly toolingClaims?: ReadonlyArray<string> | undefined;
  readonly defaultAllowlist: ReadonlyArray<string>;
  readonly commandEntries: ReadonlyArray<McpListEntry>;
  readonly toolingEntries?: ReadonlyArray<McpListEntry> | undefined;
  readonly allow?: ReadonlyArray<string> | undefined;
  readonly deny?: ReadonlyArray<string> | undefined;
  readonly tooling?: boolean | undefined;
  readonly diagnostics?: McpListResult["diagnostics"];
  readonly omittedDiagnosticCount?: number;
}

const sourceFor = (id: string, input: BuildMcpListResultInput, toolingIds: ReadonlySet<string>): string => {
  const parts: string[] = [];
  if (input.defaultAllowlist.includes(id)) parts.push("default");
  if ((input.allow ?? []).includes(id)) parts.push("allow");
  if (toolingIds.has(id)) parts.push("tooling");
  return parts.join("+");
};

export const buildMcpListResult = (input: BuildMcpListResultInput): McpListResult => {
  const toolingEntries = input.tooling === true ? (input.toolingEntries ?? []) : [];
  const owners = selectMcpOwners(
    [
      ...input.commandEntries.map((entry) => ({ ...entry, kind: "command" as const })),
      ...toolingEntries.map((entry) => ({ ...entry, kind: "tooling" as const })),
    ],
    {
      builtInCommands: input.builtInCommands,
      toolingClaims: input.tooling === true ? input.toolingClaims : [],
    },
  );
  const toolingIds = new Set(owners.flatMap((entry) => (entry.kind === "tooling" ? [entry.spec.id] : [])));
  const effective = computeEffectiveAllowlist({
    defaults: [...input.defaultAllowlist, ...toolingIds],
    allow: input.allow,
    deny: input.deny,
  });
  const toolsById = new Map<string, McpListTool>();

  for (const entry of owners) {
    const id = entry.spec.id;
    if (effective.ids.has(id)) {
      toolsById.set(id, {
        id,
        summary: entry.spec.summary,
        source: sourceFor(id, input, toolingIds),
        ...(entry.plugin === undefined ? {} : { plugin: entry.plugin }),
        destructive: entry.spec.destructive !== undefined,
      });
    }
  }

  return {
    tools: [...toolsById.values()].sort((left, right) => left.id.localeCompare(right.id)),
    diagnostics: input.diagnostics ?? [],
    ...(input.omittedDiagnosticCount === undefined
      ? {}
      : { omittedDiagnosticCount: input.omittedDiagnosticCount }),
  };
};

const buildMcpListSummary = (result: McpListResult): UiDocument => {
  const rows = result.tools.map((tool) => ({
    label: tool.id,
    tone: "info" as const,
    value: tool.source,
    fieldLayout: "aligned" as const,
    fields: [
      { label: "summary", value: tool.summary },
      ...(tool.destructive === undefined
        ? []
        : [{ label: "destructive", value: tool.destructive ? "yes" : "no" }]),
    ],
  }));
  return {
    title: "MCP tools",
    tone: "info",
    blocks: [uiRows(rows, { empty: "No MCP tools are allowed." })],
    sections:
      result.diagnostics.length === 0
        ? []
        : [
            uiSection("Diagnostics", [
              uiList(
                result.diagnostics.map((diagnostic) => `${diagnostic._tag}: ${diagnostic.message}`),
                { style: "bullet" },
              ),
            ]),
          ],
    ...countFooter(rows.length, "tool"),
  };
};

export const renderMcpListResult = (result: McpListResult, ctx?: RenderContext): string =>
  renderUiResult(buildMcpListSummary(result), ctx, () => {
    const rows = result.tools.map(
      (tool) =>
        `${tool.id}\t${tool.source}\t${tool.destructive === true ? "destructive" : "-"}\t${tool.summary}`,
    );
    const tools = rows.length === 0 ? ["(no MCP tools)"] : ["tool\tsource\tdestructive\tsummary", ...rows];
    return [
      ...tools,
      ...result.diagnostics.map((diagnostic) => `${diagnostic._tag}: ${diagnostic.message}`),
    ].join("\n");
  });
