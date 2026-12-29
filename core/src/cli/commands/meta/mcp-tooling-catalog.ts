import type { CommandIndexEntry } from "@lando/engine/cache/command-index";
import { readAppCommandCacheForCwdDetailed } from "@lando/engine/cache/command-index-writer";
import { globalCommandAliasPolicy } from "@lando/engine/commands/global-alias-policy";
import { withConfigRootResolution } from "@lando/engine/config/roots";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import type { McpAppGeneration } from "@lando/mcp/apps";
import type { McpDiagnostic, McpToolingCatalog } from "@lando/mcp/service";
import { resolveLandoRoots } from "@lando/paths";
import { ToolingCommandUnavailableError } from "@lando/sdk/errors";
import { PathsService } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { CliInvocation } from "../../../runtime/invocation-context";
import { commandAliasRegistrationError } from "../../command-alias-policy";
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
  // Read under the retained generation's roots, the same roots its refresh
  // writes under; re-resolving from disk would split reads from writes when
  // config.yml roots change mid-session (#3422). Generations built without a
  // PathsService (tests) fall back to resolving from the invocation env.
  const retainedPaths = yield* Effect.serviceOption(PathsService).pipe(Effect.provide(generation.context));
  const roots =
    retainedPaths._tag === "Some"
      ? retainedPaths.value.roots
      : yield* withConfigRootResolution(() => resolveLandoRoots({ env: invocation.env }));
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
    const { withLandoInUse } = yield* Effect.promise(() => import("@lando/state-store/in-use-lock"));
    yield* withLandoInUse(
      roots.userDataRoot,
      refreshAppCache({
        capabilities: "declared-first",
        purpose: "existing",
        cwd: invocation.cwd,
        env: invocation.env,
      }).pipe(Effect.provide(generation.context)),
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
  if (receipt.status === "fresh") {
    const payload = receipt.payload;
    // The index holds only the app's policy; the global one can change without making it stale.
    const aliasError = yield* Effect.gen(function* () {
      const graph = yield* Effect.serviceOption(PluginContributionGraph);
      return commandAliasRegistrationError({
        app: payload.aliasPolicy,
        global: yield* globalCommandAliasPolicy,
        entries: payload.entries,
        pluginIds: Option.isSome(graph) ? graph.value.commands.map((command) => command.id) : [],
      });
    }).pipe(Effect.provide(generation.context));
    if (aliasError !== undefined) return yield* Effect.fail(aliasError);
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
