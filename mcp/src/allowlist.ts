import { McpAllowlistConflictError } from "@lando/sdk/errors";
import type { DestructivePolicy } from "@lando/sdk/schema";

export const APP_CONFIG_MCP_UNSAFE_IDS: ReadonlySet<string> = new Set([
  "app:config",
  "app:config:edit",
  "app:config:set",
  "app:config:unset",
  "app:config:validate",
]);

/** Never-self-allow policy layer, separate from the destructive declaration on the spec. */
export const MCP_ALLOWLIST_FORBIDDEN_IDS: ReadonlyArray<string> = [
  ...APP_CONFIG_MCP_UNSAFE_IDS,
  "app:destroy",
  "apps:poweroff",
  "db:creds:apply",
  "meta:uninstall",
  "meta:global:disable",
  "meta:global:reconcile",
  "meta:templates:trust",
  "meta:snapshots:forget",
];

const FORBIDDEN_ID_SET = new Set(MCP_ALLOWLIST_FORBIDDEN_IDS);

/**
 * Ids MCP never exposes, whatever their provenance, descriptor, or explicit allowance.
 * Tether is an interactive-only foreground session; template consent and snapshot record removal are native-CLI-only.
 */
export const MCP_NEVER_ALLOWED_IDS: ReadonlySet<string> = new Set([
  "app:remote:tether",
  "apps:workspace:budget",
  "apps:workspace:create",
  "apps:workspace:fetch",
  "apps:workspace:export",
  "apps:workspace:list",
  "apps:workspace:remove",
  "apps:workspace:start",
  "apps:workspace:status",
  "apps:workspace:stop",
  "db:creds:apply",
  "meta:templates:trust",
  "meta:snapshots:forget",
]);

export const isMcpNeverAllowed = (id: string): boolean => MCP_NEVER_ALLOWED_IDS.has(id);

export const isAppConfigMcpUnsafeId = (id: string): boolean => APP_CONFIG_MCP_UNSAFE_IDS.has(id);

export const isMcpAllowlistForbidden = (id: string): boolean =>
  FORBIDDEN_ID_SET.has(id) || id.startsWith("meta:plugin:");

interface McpAllowlistSpecView {
  readonly id: string;
  readonly mcpAllowed?: boolean;
  readonly destructive?: DestructivePolicy;
}

/** Destructive exactly when the command declares a policy, however that policy gets consent. */
export const isMcpDestructiveCommand = (spec: McpAllowlistSpecView): boolean =>
  spec.destructive !== undefined;

export const assertMcpAllowlistSafe = (spec: McpAllowlistSpecView): void => {
  if (
    spec.mcpAllowed === true &&
    (isMcpDestructiveCommand(spec) || isMcpAllowlistForbidden(spec.id) || isMcpNeverAllowed(spec.id))
  ) {
    throw new McpAllowlistConflictError({
      message: `Command ${spec.id} is a destructive or MCP-forbidden surface and must not set mcpAllowed: true.`,
      commandId: spec.id,
      remediation:
        "Remove `mcpAllowed: true` from this command. Destructive commands are exposed to MCP only via explicit `mcp.allow` config, never by self-allowing.",
    });
  }
};

export const computeMcpDefaultAllowlist = (
  specs: ReadonlyArray<McpAllowlistSpecView>,
): ReadonlyArray<string> => {
  const ids = new Set<string>();
  for (const spec of specs) {
    if (spec.mcpAllowed !== true || isMcpNeverAllowed(spec.id)) continue;
    assertMcpAllowlistSafe(spec);
    ids.add(spec.id);
  }
  return [...ids].sort((left, right) => left.localeCompare(right));
};

export const filterMcpDefaultAllowlist = (
  defaults: readonly string[],
  entries: readonly {
    readonly spec: McpAllowlistSpecView;
    readonly plugin?: { readonly name: string; readonly source: "bundled" | "external" };
  }[],
): readonly string[] => {
  const defaultIds = new Set(defaults);
  return entries
    .filter(
      (entry) =>
        defaultIds.has(entry.spec.id) &&
        !isMcpNeverAllowed(entry.spec.id) &&
        (entry.plugin === undefined ||
          (entry.plugin.source === "bundled" &&
            entry.spec.mcpAllowed === true &&
            !isMcpDestructiveCommand(entry.spec))),
    )
    .map((entry) => entry.spec.id);
};
