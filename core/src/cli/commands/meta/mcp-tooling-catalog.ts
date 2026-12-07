import type { CommandIndexEntry } from "@lando/engine/cache/command-index";
import { readAppCommandCacheForCwdDetailed } from "@lando/engine/cache/command-index-writer";
import { withConfigRootResolution } from "@lando/engine/config/roots";
import type { McpAppGeneration } from "@lando/mcp/apps";
import type { McpDiagnostic, McpToolingCatalog } from "@lando/mcp/service";
import { resolveLandoRoots } from "@lando/paths";
import { ToolingCommandUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { CliInvocation } from "../../../runtime/invocation-context";
import { toolingCacheRecovery } from "../../tooling-cache-status";
import { toolingSpecFromRegistered } from "./mcp-tooling";

export const toolingCatalogFromCache = (
  revision: string,
  commands: readonly CommandIndexEntry[],
): McpToolingCatalog => {
  const unavailable: McpDiagnostic[] = [];
  const entries = commands.flatMap((command) => {
    if (command.visibility === "internal") return [];
    switch (command._tag) {
      case "Disabled":
        return [];
      case "Unavailable": {
        const diagnostic = command.diagnostic;
        unavailable.push({
          commandId: command.id,
          kind: "tooling",
          sourceKind: command.sourceKind === "tooling" ? "landofile" : "bun-script",
          _tag: diagnostic._tag,
          message: diagnostic.message,
          ...(diagnostic.remediation === undefined ? {} : { remediation: diagnostic.remediation }),
          ...(diagnostic.issues === undefined
            ? {}
            : {
                issues: diagnostic.issues,
                omittedIssueCount: diagnostic.omittedIssueCount ?? 0,
              }),
          ...(diagnostic.source === undefined ? {} : { source: diagnostic.source }),
        });
        return [];
      }
      case "Ready":
        return [{ spec: toolingSpecFromRegistered({ ...command, hidden: false }), kind: "tooling" as const }];
      default:
        return command satisfies never;
    }
  });
  return { revision, entries, unavailable, claims: commands.map((command) => command.id) };
};

export const readMcpToolingCatalog = Effect.fnUntraced(function* (generation: McpAppGeneration) {
  const invocation = yield* CliInvocation;
  const roots = yield* withConfigRootResolution(() => resolveLandoRoots({ env: invocation.env }));
  const options = {
    cwd: invocation.cwd,
    env: invocation.env,
    roots,
    includeScriptInventory: true,
  };
  let receipt = yield* readAppCommandCacheForCwdDetailed(options);
  if (receipt.status !== "fresh" && receipt.sourcePath !== undefined) {
    const sourcePath = receipt.sourcePath;
    const { refreshAppCache } = yield* Effect.promise(() => import("../app-cache-refresh"));
    yield* refreshAppCache({ cwd: invocation.cwd, env: invocation.env }).pipe(
      Effect.provide(generation.context),
    );
    receipt = yield* readAppCommandCacheForCwdDetailed(options);
    if (receipt.status !== "fresh") {
      const recovery = toolingCacheRecovery(receipt);
      return yield* Effect.fail(
        new ToolingCommandUnavailableError({
          message: `Tooling metadata is unavailable (${recovery.reason}${recovery.staleReason === undefined ? "" : `: ${recovery.staleReason}`}).`,
          commandId: "meta:mcp",
          tool: "tooling",
          ...recovery,
          sourcePath: recovery.sourcePath ?? sourcePath,
        }),
      );
    }
  }
  return receipt.status === "fresh"
    ? toolingCatalogFromCache(
        JSON.stringify([
          receipt.payload.sourceContentHash,
          receipt.payload.entriesFingerprint ?? receipt.payload.entries,
        ]),
        receipt.payload.entries,
      )
    : ({ revision: receipt.status, entries: [], unavailable: [], claims: [] } satisfies McpToolingCatalog);
});
