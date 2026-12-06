import { mergeCommandAliasPolicies } from "@lando/engine/commands/alias-policy";
import type { CommandAliasPolicy } from "@lando/engine/commands/ownership";
import { findAppRoot } from "@lando/landofile/discovery";
import { Effect } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { builtInCommandNamespace } from "./built-in-command-facts";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import { printCommandHelp } from "./compiled-help";
import { type TypeableName, commandNames } from "./help-names";
import type { PluginCommandCatalog } from "./plugin-command-catalog";
import { readCliAppCommandCache } from "./tooling-command-cache";

/**
 * The app's own alias policy for help on a built-in, which never rebuilds the index: a fresh index
 * holds it; otherwise the composed Landofile is read read-only, as routing does, and a Landofile that
 * won't load leaves the last index's policy.
 */
const appAliasPolicy = Effect.fnUntraced(function* (appRoot: string) {
  const receipt = yield* readCliAppCommandCache({ cwd: appRoot, rebuild: false }).pipe(
    Effect.catch(() => Effect.succeed(null)),
  );
  if (receipt?.status === "fresh") return receipt.payload.aliasPolicy;
  const { readComposedAliasPolicy } = yield* Effect.promise(() => import("./composed-alias-policy"));
  const composed = yield* readComposedAliasPolicy(appRoot);
  if (composed._tag === "Success") return composed.success;
  return receipt?.status === "stale" ? receipt.aliasPolicy : undefined;
});

/** A built-in's help names: the spellings that reach it under an effective alias policy. */
export const builtInCommandNames = (commandId: string, policy?: CommandAliasPolicy): TypeableName =>
  commandNames(commandId, builtInCommandNamespace(policy).command("built-in", commandId)?.spellings ?? [], {
    taskName: false,
  });

/**
 * A built-in's help names under the invocation's effective alias policy, app layer included. A built-in
 * that owns a reserved name, such as `scratch` or `init`, runs alike in every directory, so its help
 * never reads the cwd app.
 */
export const builtInHelpNames = Effect.fnUntraced(function* (
  commandId: string,
  globalPolicy: CommandAliasPolicy | undefined,
) {
  const reserved = builtInCommandNamespace()
    .command("built-in", commandId)
    ?.spellings.some((spelling) => spelling.kind === "reserved");
  const appRoot = reserved === true ? undefined : yield* findAppRoot((yield* CliInvocation).cwd);
  const app = appRoot === undefined ? undefined : yield* appAliasPolicy(appRoot);
  return builtInCommandNames(commandId, mergeCommandAliasPolicies(globalPolicy, app));
});

/** Print a built-in's help, named by the spellings that reach it under the invocation's policy. */
export const printBuiltInHelp = async (entry: BuiltInCommandEntry, catalog: PluginCommandCatalog) => {
  const names = builtInHelpNames(entry.spec.id, catalog.globalAliasPolicy);
  const resolved = await Effect.runPromise(
    catalog.context === undefined ? names : names.pipe(Effect.provideService(CliInvocation, catalog.context)),
  );
  return printCommandHelp(entry, resolved, catalog.context);
};
