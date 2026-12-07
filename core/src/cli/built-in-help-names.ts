import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import { Effect } from "effect";
import { CliInvocation, type CliInvocationContext } from "../runtime/invocation-context";
import { builtInCommandNamespace } from "./built-in-command-facts";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import { indexCommandView } from "./command-catalog";
import { printCommandHelp } from "./compiled-help";
import { builtInCommandNames } from "./help-names";
import type { PluginCommandCatalog } from "./plugin-command-catalog";
import { routedIndexView } from "./routed-alias-policy";
import { readCliAppCommandCache } from "./tooling-command-cache";
import type { BuiltInReach, RoutedAliasPolicy } from "./tooling-route";

// The cwd's index, never rebuilt; an index read that fails leaves the global policy to name commands.
const indexReceipt = (cwd: string) =>
  readCliAppCommandCache({ cwd, rebuild: false }).pipe(Effect.catch(() => Effect.succeed(null)));

/**
 * The policy a host-proxy call routes by, the index's fresh or last known app layer over the global
 * policy, for its help, which like its routing never reads the Landofile.
 */
export const hostProxyAliasPolicy = async (
  context: CliInvocationContext,
  globalPolicy: CommandAliasPolicy | undefined,
): Promise<RoutedAliasPolicy> => {
  const read = Effect.map(
    indexReceipt(context.cwd),
    (receipt) => indexCommandView(receipt, globalPolicy).policy,
  );
  return { policy: await Effect.runPromise(read.pipe(Effect.provideService(CliInvocation, context))) };
};

/**
 * A built-in's help names under the invocation's effective alias policy, app layer included. The app
 * layer routing already read is reused, so an invocation reads it once. A built-in that owns a
 * reserved name, such as `scratch` or `init`, runs alike in every directory, so its help never reads
 * the cwd app.
 */
export const builtInHelpNames = Effect.fnUntraced(function* (
  commandId: string,
  globalPolicy: CommandAliasPolicy | undefined,
  routed: RoutedAliasPolicy | undefined,
) {
  if (routed !== undefined) return builtInCommandNames(commandId, routed.policy);
  const reserved = builtInCommandNamespace()
    .command("built-in", commandId)
    ?.spellings.some((spelling) => spelling.kind === "reserved");
  if (reserved === true) return builtInCommandNames(commandId, globalPolicy);
  const receipt = yield* indexReceipt((yield* CliInvocation).cwd);
  // Without a fresh index the built-in is named by the policy dispatch routes it by then.
  const view = yield* routedIndexView(receipt, globalPolicy);
  return builtInCommandNames(commandId, view.policy);
});

/**
 * Print a built-in's help, named by the spellings that reach it under the invocation's policy and
 * explaining `resolution`, the verdict that routed the typed token to it.
 */
export const printBuiltInHelp = async (
  entry: BuiltInCommandEntry,
  catalog: PluginCommandCatalog,
  { resolution, routedPolicy }: BuiltInReach,
) => {
  const names = builtInHelpNames(entry.spec.id, catalog.globalAliasPolicy, routedPolicy);
  const resolved = await Effect.runPromise(
    catalog.context === undefined ? names : names.pipe(Effect.provideService(CliInvocation, catalog.context)),
  );
  return printCommandHelp(entry, { names: resolved, resolution }, catalog.context);
};
