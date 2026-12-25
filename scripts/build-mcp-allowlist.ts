#!/usr/bin/env bun
/**
 * Regenerate `mcp/src/generated/mcp-allowlist.ts` from every
 * reviewed built-in and bundled plugin commands with `mcpAllowed: true`.
 *
 * Inputs:
 *   - `core/src/cli/built-in-command-registry.ts` (the canonical command index)
 *   - `core/src/cli/generated/bundled-command-descriptors.ts` (reviewed plugin metadata)
 *
 * Output:
 *   - `mcp/src/generated/mcp-allowlist.ts` — plain literal data (no
 *     command/Effect imports) listing the default set of canonical command ids
 *     `lando mcp` exposes as tools. Keeping it a literal-data module means a
 *     consumer never pulls the compiled CLI command graph into scope.
 *
 * Freshness: `core/test/cli/mcp-allowlist.test.ts` re-derives the list and
 * asserts this module matches the live command specs.
 */
import { resolve } from "node:path";

import {
  assertMcpAllowlistSafe,
  computeMcpDefaultAllowlist,
  isAppConfigMcpUnsafeId,
  isMcpNeverAllowed,
} from "@lando/mcp/allowlist";
import {
  APP_CONFIG_MCP_META,
  BUILT_IN_COMMAND_META,
  TEMPLATE_MCP_META,
} from "../core/src/cli/built-in-command-meta.ts";
import { destructivePolicyOf } from "../core/src/cli/destructive-policy.ts";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../core/src/cli/generated/bundled-command-descriptors.ts";
import { writeFormattedOutput } from "./_codegen-output.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const OUTPUT = resolve(REPO_ROOT, "mcp/src/generated/mcp-allowlist.ts");

const HEADER = `/**
 * **GENERATED FILE** — do not edit by hand.
 *
 * Regenerate via \`bun run scripts/build-mcp-allowlist.ts\`.
 *
 * Source of truth: pure built-in command metadata and bundled plugin descriptors with \`mcpAllowed: true\`.
 */`;

const renderModule = (ids: ReadonlyArray<string>): string => {
  const body = ids.map((id) => `  ${JSON.stringify(id)},`).join("\n");
  return [HEADER, "", `export const MCP_DEFAULT_ALLOWLIST: ReadonlyArray<string> = [\n${body}\n];`, ""].join(
    "\n",
  );
};

const main = async (): Promise<void> => {
  const builtInSpecs = BUILT_IN_COMMAND_META.flatMap<
    Parameters<typeof computeMcpDefaultAllowlist>[0][number]
  >((meta) => {
    if (isMcpNeverAllowed(meta.id)) return [];
    assertMcpAllowlistSafe(meta);
    if (isAppConfigMcpUnsafeId(meta.id) && meta.id !== "app:config") return [];
    if (meta.id === "app:config") return APP_CONFIG_MCP_META;
    if (meta.id === "meta:templates:validate") return TEMPLATE_MCP_META;
    return [meta];
  });
  const ids = computeMcpDefaultAllowlist([
    ...builtInSpecs,
    ...BUNDLED_COMMAND_DESCRIPTORS.map(({ destructive, ...descriptor }) => {
      const policy = destructivePolicyOf(destructive);
      return policy === undefined ? descriptor : { ...descriptor, destructive: policy };
    }),
  ]);
  await writeFormattedOutput(OUTPUT, renderModule(ids));
  console.log(`[build-mcp-allowlist] wrote ${OUTPUT} (${ids.length} tools)`);
};

if (import.meta.main) await main();
