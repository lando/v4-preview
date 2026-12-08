import { type CommandAliasPolicy, mergeCommandAliasPolicies } from "@lando/engine/commands/alias-policy";
import { aliasDisabledByPolicy } from "@lando/engine/commands/ownership";
import {
  type CommandAliasConflictError,
  type CommandAliasTargetError,
  CommandAliasUnresolvedError,
} from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { Effect } from "effect";
import { type PluginCatalogOption, canonicalBuiltIn, listPluginRows } from "./alias-route";
import { builtInCommandNamespace } from "./built-in-command-facts";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import { commandAliasRegistrationError } from "./command-alias-policy";
import { aliasIntent, composedAliasPolicyOnce, globalPolicyWithoutMoves } from "./routed-alias-policy";
import { customResolution, tokenResolution } from "./token-resolution";
import type { ToolingRoute } from "./tooling-route";

export interface UnindexedTokenInput extends PluginCatalogOption {
  readonly token: string;
  /** The built-in the token runs by default, when it is a built-in alias. */
  readonly entry: BuiltInCommandEntry | undefined;
  readonly appRoot: string;
  /** The app policy the last (stale) index recorded; absent when there is no readable index. */
  readonly lastKnown: CommandAliasPolicy | undefined;
}

/**
 * Rebuild the index, then route; `target` is the command an alias binding selected, if one did, and
 * `policy` the effective policy that forced the rebuild, which still judges the token if it fails.
 */
export interface UnindexedRebuild {
  readonly _tag: "rebuild";
  readonly target: string | undefined;
  readonly policy: CommandAliasPolicy | undefined;
}

/**
 * Which policy layers route a token: the app's over the global, or the global alone, standing in for
 * a Landofile that won't load. `app` is the composed policy, or the last index's when the Landofile
 * won't load, whose moved tokens the global-only policy then leaves out.
 */
interface PolicyLayers {
  readonly layers: "app-and-global" | "global-only";
  readonly app: CommandAliasPolicy | undefined;
}

/**
 * Route a token by one policy; `rebuild` when anything but a built-in or a global plugin binding answers
 * it. A plugin binding the app layer made waits for the rebuilt index, which validates every app binding.
 */
const routeByPolicy = Effect.fnUntraced(function* (
  input: UnindexedTokenInput,
  { layers, app }: PolicyLayers,
): Effect.fn.Return<ToolingRoute | UnindexedRebuild, CommandAliasConflictError | CommandAliasTargetError> {
  // Without the Landofile, the tokens the last index moved stay out of the policy that routes, so help
  // on what this routes never lists a spelling dispatch refuses.
  const policy =
    layers === "app-and-global"
      ? mergeCommandAliasPolicies(input.catalog?.globalAliasPolicy, app)
      : globalPolicyWithoutMoves(input.catalog?.globalAliasPolicy, app);
  const { token } = input;
  const owner = builtInCommandNamespace(policy).lookup(token);
  switch (owner.kind) {
    case "command": {
      const builtIn = canonicalBuiltIn(owner.owner.id);
      if (builtIn !== undefined)
        return {
          _tag: "built-in",
          commandId: builtIn.spec.id,
          entry: builtIn,
          resolution: tokenResolution(token, owner, policy),
          routedPolicy: { policy },
        } as const;
      break;
    }
    case "alias-disabled":
      // Only the policy's own disabled entry is final: a `custom` binding of the token wins over it, and
      // with aliases off a task keeps its own name, which the rebuilt index decides.
      if (aliasDisabledByPolicy(policy, token)) return { _tag: "alias-disabled", token } as const;
      break;
    case "reserved":
    case "unowned":
      break;
    default:
      return owner satisfies never;
  }
  // With aliases off, a binding is inert: only a task's own name can still answer the token.
  const target = policy?.enabled === false ? undefined : policy?.custom?.[token];
  const globalBinding = policy?.globalCustom?.includes(token) === true;
  if (target === undefined || !(globalBinding || (layers === "global-only" && !target.startsWith("app:"))))
    return { _tag: "rebuild", target, policy } as const;
  const plugins = yield* listPluginRows(input);
  // No task can hold a token a global binding gives a plugin, so it runs without waiting on the index;
  // an app layer's binding to a plugin waits for the rebuilt index to validate it.
  if ((layers === "global-only" || globalBinding) && plugins.some((row) => row.id === target))
    return {
      _tag: "plugin",
      commandId: target,
      token: target,
      resolution: customResolution(token, policy),
    } as const;
  // A global binding never selects a task, so one that reaches no command refuses without a rebuild.
  const policyError = globalBinding
    ? commandAliasRegistrationError({
        global: input.catalog?.globalAliasPolicy,
        pluginIds: plugins.map((row) => row.id),
        token,
      })
    : undefined;
  if (policyError !== undefined) return yield* Effect.fail(policyError);
  return { _tag: "rebuild", target, policy } as const;
});

/**
 * Route a token while the app's command index is missing or stale, so a `commandAliases` edit takes
 * effect on the next command without a rebuild in front of every built-in. The app's fully composed
 * policy is read without include acquisition, pin publication, or planning, and layered over the
 * global one. `rebuild` means the token names a task, a script, or nothing yet: rebuild, then route.
 */
export const routeUnindexedToken = Effect.fnUntraced(function* (
  input: UnindexedTokenInput,
): Effect.fn.Return<
  ToolingRoute | UnindexedRebuild,
  CommandAliasConflictError | CommandAliasTargetError | CommandAliasUnresolvedError
> {
  const { token, entry, appRoot, catalog } = input;
  const global = catalog?.globalAliasPolicy;
  const composed = yield* composedAliasPolicyOnce(appRoot);
  if (composed._tag === "Success")
    return yield* routeByPolicy(input, { layers: "app-and-global", app: composed.success });
  // Without the Landofile, the global policy decides when the app's last known policy left this
  // token alone; otherwise the app moved it, and Lando refuses rather than guess where to.
  const lastKnown = mergeCommandAliasPolicies(global, input.lastKnown);
  const globalOnly = mergeCommandAliasPolicies(global, undefined);
  if (aliasIntent(lastKnown, token) === aliasIntent(globalOnly, token))
    return yield* routeByPolicy(input, { layers: "global-only", app: input.lastKnown });
  // A token with no built-in of its own has nothing to fall back to: the rebuild reports the load error.
  if (entry === undefined)
    return { _tag: "rebuild", target: lastKnown?.custom?.[token], policy: lastKnown } as const;
  const error = composed.failure;
  const safeToken = escapeDiagnosticText(token);
  return yield* Effect.fail(
    new CommandAliasUnresolvedError({
      message: `Lando can't tell what \`lando ${safeToken}\` runs: this app's Landofile commandAliases changed it when Lando last read them, and the Landofile now fails to load. ${escapeDiagnosticText(error.message)}`,
      alias: token,
      commandId: entry.spec.id,
      loadError: error,
      remediation: `${error.remediation === undefined ? "Fix the Landofile error above." : escapeDiagnosticText(error.remediation)} To run the built-in anyway, use \`lando ${entry.spec.id}\`.`,
    }),
  );
});
