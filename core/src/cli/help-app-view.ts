import { Effect, Exit } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { type CommandView, buildCommandCatalog, commandView } from "./command-catalog";
import { renderAliasResolutionFailure } from "./dynamic-tooling";
import type { PluginCommandCatalog, PluginCommandListing } from "./plugin-command-catalog";
import { toolingMetadataStatus } from "./tooling-cache-status";
import { readCliAppCommandCache } from "./tooling-command-cache";

/** The app's commands (when fresh) under the effective alias policy, which applies outside apps too. */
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
      const cache = result.success.status === "fresh" ? result.success.payload : null;
      return {
        app: cache !== null,
        view: commandView(cache),
        toolingMetadata: toolingMetadataStatus(result.success),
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
): PluginCommandListing["rows"] =>
  buildCommandCatalog(rows, view).entries.flatMap((entry) =>
    entry.plugin === undefined || entry.hidden ? [] : [{ ...entry.plugin, tokens: entry.tokens }],
  );
