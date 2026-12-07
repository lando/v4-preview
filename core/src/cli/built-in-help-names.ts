import { findAppRoot } from "@lando/landofile/discovery";
import { Effect } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { builtInCommandNamespace } from "./built-in-command-facts";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import { printCommandHelp } from "./compiled-help";
import type { HelpTokenResolution } from "./help-command-descriptor";
import { builtInCommandNames } from "./help-names";
import type { PluginCommandCatalog } from "./plugin-command-catalog";
import { readCliAppCommandCache } from "./tooling-command-cache";

/**
 * The app's alias policy for help on a built-in, which never rebuilds the index: a fresh index holds
 * it. Without one, the built-in is named as dispatch routes it then, by its own aliases.
 */
const appAliasPolicy = Effect.fnUntraced(function* (appRoot: string) {
  const receipt = yield* readCliAppCommandCache({ cwd: appRoot, rebuild: false }).pipe(
    Effect.catch(() => Effect.succeed(null)),
  );
  return receipt?.status === "fresh" ? receipt.payload.aliasPolicy : undefined;
});

/**
 * A built-in's help names under the app's alias policy. A built-in that owns a reserved name, such as
 * `scratch` or `init`, runs alike in every directory, so its help never reads the cwd app.
 */
export const builtInHelpNames = Effect.fnUntraced(function* (commandId: string) {
  const reserved = builtInCommandNamespace()
    .command("built-in", commandId)
    ?.spellings.some((spelling) => spelling.kind === "reserved");
  const appRoot = reserved === true ? undefined : yield* findAppRoot((yield* CliInvocation).cwd);
  const app = appRoot === undefined ? undefined : yield* appAliasPolicy(appRoot);
  return builtInCommandNames(commandId, app);
});

/**
 * Print a built-in's help, named by the spellings that reach it under the invocation's policy and
 * explaining `resolution`, the verdict that routed the typed token to it.
 */
export const printBuiltInHelp = async (
  entry: BuiltInCommandEntry,
  catalog: PluginCommandCatalog,
  resolution: HelpTokenResolution,
) => {
  const names = builtInHelpNames(entry.spec.id);
  const resolved = await Effect.runPromise(
    catalog.context === undefined ? names : names.pipe(Effect.provideService(CliInvocation, catalog.context)),
  );
  return printCommandHelp(entry, { names: resolved, resolution }, catalog.context);
};
