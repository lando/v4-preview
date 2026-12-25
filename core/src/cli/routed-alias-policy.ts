import { dirname } from "node:path";
import { type CommandAliasPolicy, mergeCommandAliasPolicies } from "@lando/engine/commands/alias-policy";
import { type DiscoveryOperation, currentDiscoveryOperation } from "@lando/landofile/operation-scope";
import { Effect } from "effect";
import { BUILT_IN_COMMAND_FACTS, builtInCommandNamespace } from "./built-in-command-facts";
import { indexCommandView, indexedAppAliasPolicy } from "./command-catalog";
import type { readComposedAliasPolicy as readComposedAliasPolicyType } from "./composed-alias-policy";
import type { CliAppCommandCacheReadResult } from "./tooling-cache-status";

type ComposedRead = Effect.Success<ReturnType<typeof readComposedAliasPolicyType>>;

// One composed read per app per invocation: routing, help, and the plugin catalog share it.
const composedReads = new WeakMap<DiscoveryOperation, Map<string, ComposedRead>>();

/** The app's composed policy, read once per discovery operation however many surfaces ask. */
export const composedAliasPolicyOnce = Effect.fnUntraced(function* (appRoot: string) {
  const operation = currentDiscoveryOperation();
  const reads = operation === undefined ? undefined : (composedReads.get(operation) ?? new Map());
  const known = reads?.get(appRoot);
  if (known !== undefined) return known;
  const { readComposedAliasPolicy } = yield* Effect.promise(() => import("./composed-alias-policy"));
  const read = yield* readComposedAliasPolicy(appRoot);
  if (operation !== undefined && reads !== undefined) composedReads.set(operation, reads.set(appRoot, read));
  return read;
});

/** What a policy makes of a token, without plugin metadata: a built-in, disabled, or a binding. */
export const aliasIntent = (policy: CommandAliasPolicy | undefined, token: string): string => {
  const owner = builtInCommandNamespace(policy).lookup(token);
  switch (owner.kind) {
    case "command":
      return `built-in ${owner.owner.id}`;
    case "alias-disabled":
      return "disabled";
    case "reserved":
    case "unowned":
      return `bound ${policy?.custom?.[token] ?? ""}`;
    default:
      return owner satisfies never;
  }
};

/**
 * The alias policy that names commands while the app's index can't be rebuilt, so help advertises only
 * spellings dispatch routes: the composed Landofile policy when it loads; otherwise the global policy
 * alone, less every token the app's last known policy moved, which dispatch refuses.
 */
export const unindexedHelpPolicy = Effect.fnUntraced(function* (
  appRoot: string,
  global: CommandAliasPolicy | undefined,
  lastKnownApp: CommandAliasPolicy | undefined,
) {
  const composed = yield* composedAliasPolicyOnce(appRoot);
  if (composed._tag === "Success") return mergeCommandAliasPolicies(global, composed.success);
  return globalPolicyWithoutMoves(global, lastKnownApp);
});

/**
 * The policy that routes while the Landofile won't load: the global policy alone, less every token the
 * app's last known policy moved, which dispatch refuses rather than guess where it now goes.
 */
export const globalPolicyWithoutMoves = (
  global: CommandAliasPolicy | undefined,
  lastKnownApp: CommandAliasPolicy | undefined,
): CommandAliasPolicy | undefined => {
  const lastKnown = mergeCommandAliasPolicies(global, lastKnownApp);
  const globalOnly = mergeCommandAliasPolicies(global, undefined);
  const tokens = new Set([
    ...BUILT_IN_COMMAND_FACTS.aliases.map(([alias]) => alias),
    ...Object.keys(lastKnown?.custom ?? {}),
  ]);
  const moved = new Set(
    [...tokens].filter((token) => aliasIntent(lastKnown, token) !== aliasIntent(globalOnly, token)),
  );
  if (moved.size === 0) return globalOnly;
  const kept = (token: string) => !moved.has(token);
  return {
    ...globalOnly,
    custom: Object.fromEntries(Object.entries(globalOnly?.custom ?? {}).filter(([token]) => kept(token))),
    globalCustom: (globalOnly?.globalCustom ?? []).filter(kept),
    disabled: [...(globalOnly?.disabled ?? []), ...moved],
  };
};

/**
 * The view every surface names commands by for an index read, so root help, targeted help, and the
 * plugin catalog follow the policy dispatch routes by: a fresh index's; otherwise, inside an app, the
 * policy `unindexedHelpPolicy` derives from the composed Landofile, or from the last index's app policy
 * when the Landofile won't load.
 */
export const routedIndexView = Effect.fnUntraced(function* (
  receipt: CliAppCommandCacheReadResult | null | undefined,
  global: CommandAliasPolicy | undefined,
) {
  const indexed = indexCommandView(receipt, global);
  // The app is the one whose Landofile the index read found; no index read, no app, and no second
  // discovery, which roots Lando can't resolve would fail.
  if (
    receipt === null ||
    receipt === undefined ||
    receipt.status === "fresh" ||
    receipt.sourcePath === undefined
  )
    return indexed;
  const appRoot = dirname(receipt.sourcePath);
  return { ...indexed, policy: yield* unindexedHelpPolicy(appRoot, global, indexedAppAliasPolicy(receipt)) };
});
