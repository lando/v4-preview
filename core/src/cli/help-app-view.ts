import { Effect, Exit } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { type CommandView, buildCommandCatalog } from "./command-catalog";
import { renderAliasResolutionFailure } from "./dynamic-tooling";
import type { PluginCommandCatalog, PluginCommandListing } from "./plugin-command-catalog";
import { routedIndexView } from "./routed-alias-policy";
import { type ToolingMetadataStatus, toolingMetadataStatus } from "./tooling-cache-status";
import { readCliAppCommandCache } from "./tooling-command-cache";
import { spellingsRoutedWithoutIndex } from "./tooling-route";

/** The app's commands (when fresh) under the alias policy routing applies to this index state. */
export const readHelpCache = async (catalog: PluginCommandCatalog) => {
  const context = catalog.context;
  const operation = Effect.result(readCliAppCommandCache({ includeScriptInventory: true }));
  const exit = await Effect.runPromiseExit(
    context === undefined ? operation : operation.pipe(Effect.provideService(CliInvocation, context)),
  );
  if (Exit.isFailure(exit)) throw exit.cause;
  const result = exit.value;
  switch (result._tag) {
    case "Failure":
      await renderAliasResolutionFailure(result.failure, context);
      return undefined;
    case "Success": {
      const receipt = result.success;
      const view = routedIndexView(receipt, catalog.globalAliasPolicy);
      return {
        app: receipt.status === "fresh",
        view: await Effect.runPromise(
          context === undefined ? view : view.pipe(Effect.provideService(CliInvocation, context)),
        ),
        toolingMetadata: toolingMetadataStatus(receipt),
      };
    }
    default:
      return result satisfies never;
  }
};

/** Listed plugin commands under `view`, each with the spellings that reach it. */
export const pluginRowsForView = (
  rows: PluginCommandListing["rows"],
  view: CommandView,
  metadata: ToolingMetadataStatus,
): PluginCommandListing["rows"] =>
  buildCommandCatalog(rows, view).entries.flatMap((entry) => {
    const tokens = spellingsRoutedWithoutIndex(entry.tokens, metadata, rows, view.policy);
    return entry.plugin === undefined || entry.hidden || tokens.length === 0
      ? []
      : [{ ...entry.plugin, tokens }];
  });
