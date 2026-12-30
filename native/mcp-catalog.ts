// Refresh with `bun native/mcp-catalog.ts > native/mcp-catalog.json` after codegen.
// Only the reviewed ship list is loaded. No app, installation or plugin discovery.
import { MCP_DEFAULT_ALLOWLIST } from "@lando/mcp/generated-allowlist";
import { loadAllBuiltInCommandSpecs } from "../core/src/cli/built-in-command-registry";
import { mcpRegistryFromBuiltIns } from "../core/src/cli/commands/meta/mcp-registry";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../core/src/cli/generated/bundled-command-descriptors";
import { UNIVERSAL_FORMAT_FLAG_NAMES } from "../core/src/cli/spec/format-capabilities";
import { BUNDLED_PLUGIN_MODULES } from "../core/src/plugins/generated/bundled";
import { isMcpNeverAllowed } from "../mcp/src/allowlist";
import type { McpCommandEntry } from "../mcp/src/registry";
import { makeToolVariant, unionTool } from "../mcp/src/tool-variants";

const builtins = mcpRegistryFromBuiltIns(await loadAllBuiltInCommandSpecs());
const plugins: McpCommandEntry[] = [];
for (const descriptor of BUNDLED_COMMAND_DESCRIPTORS) {
  const { id, summary, pluginName, destructive } = descriptor;
  if (isMcpNeverAllowed(id)) continue;
  const owner = BUNDLED_PLUGIN_MODULES.find((plugin) => plugin.name === pluginName);
  const load = owner?.commands?.get(id);
  if (!load) throw new TypeError(`Missing bundled command ${id}`);
  const spec = await load();
  const flags = Object.fromEntries(
    Object.entries(spec.flags ?? {}).filter(([name]) => !UNIVERSAL_FORMAT_FLAG_NAMES.has(name)),
  );
  plugins.push({
    kind: "command",
    plugin: { name: pluginName, source: "bundled", provenance: "bundled" },
    spec: {
      id,
      summary,
      flags,
      args: spec.args ?? {},
      ...(destructive ? { destructive: destructive === true ? "always" : destructive } : {}),
      resultSchema: spec.resultSchema,
      run: (input) => spec.run({ ...input, parsedArgv: input.parsedArgv ?? [] }),
    },
  });
}
const entries = [...plugins, ...builtins.commandEntries].sort(
  (a, b) => Number(!a.plugin) - Number(!b.plugin) || a.spec.id.localeCompare(b.spec.id),
);
const rows = entries.map((entry) => {
  const id = entry.spec.id;
  const { tool } = unionTool(id, [makeToolVariant(entry, undefined)]);
  return { tool, plugin: entry.plugin, enabled: MCP_DEFAULT_ALLOWLIST.includes(id) };
});
console.log(JSON.stringify(rows));
