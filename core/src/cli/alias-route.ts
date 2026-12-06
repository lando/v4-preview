import { mergeCommandAliasPolicies } from "@lando/engine/commands/alias-policy";
import type { CommandAliasPolicy } from "@lando/engine/commands/ownership";
import {
  type CommandAliasConflictError,
  type CommandAliasTargetError,
  CommandAliasUnresolvedError,
} from "@lando/sdk/errors";
import { Effect } from "effect";
import { builtInCommandNamespace } from "./built-in-command-facts";
import { type BuiltInCommandEntry, builtInCommandEntries } from "./built-in-command-registry";
import { commandAliasRegistrationError } from "./command-alias-policy";
import { type CommandCatalog, type CommandView, buildCommandCatalog } from "./command-catalog";
import { escapeDiagnosticText } from "./diagnostic-text";
import { type PluginCommandCatalog, createPluginCommandCatalog } from "./plugin-command-catalog";
import type { ToolingRoute } from "./tooling-route";

interface PluginCatalogOption {
  /** The invocation's plugin catalog, which also carries the global alias policy. */
  readonly catalog?: PluginCommandCatalog | undefined;
}

const canonicalBuiltIn = (commandId: string): BuiltInCommandEntry | undefined =>
  builtInCommandEntries.find((entry) => entry.spec.id === commandId);

export const listPluginRows = (options: PluginCatalogOption) =>
  Effect.promise(() => (options.catalog ?? createPluginCommandCatalog()).list()).pipe(
    Effect.map((listing) => listing.rows),
  );

/**
 * Route a token by who owns it under the view's effective alias policy, or undefined when no command
 * owns it. A token a built-in owns routes there before plugin metadata is acquired or the rest of the
 * policy is validated, so a broken unrelated binding never blocks a maintenance command such as
 * `lando destroy`. Every other route validates the effective policy first.
 */
export const routeByOwnership = Effect.fnUntraced(function* (
  token: string,
  view: CommandView,
  options: PluginCatalogOption,
  routeTooling: (catalog: CommandCatalog, id: string) => ToolingRoute = () => ({ _tag: "not-tooling" }),
): Effect.fn.Return<ToolingRoute | undefined, CommandAliasConflictError | CommandAliasTargetError> {
  // Plugins claim only what built-ins and tooling leave, so a built-in owner needs no plugin metadata.
  const localOwner = buildCommandCatalog([], view).namespace.lookup(token);
  if (localOwner.kind === "command" && localOwner.owner.source === "built-in") {
    const entry = canonicalBuiltIn(localOwner.owner.id);
    return entry === undefined
      ? ({ _tag: "not-tooling" } as const)
      : ({ _tag: "built-in", commandId: entry.spec.id, entry } as const);
  }
  const plugins = yield* listPluginRows(options);
  const catalog = buildCommandCatalog(plugins, view);
  const policyError = commandAliasRegistrationError({
    app: view.app,
    global: view.global,
    entries: view.entries,
    pluginIds: plugins.map((entry) => entry.id),
    token,
  });
  if (policyError !== undefined) return yield* Effect.fail(policyError);

  const ownership = catalog.namespace.lookup(token);
  switch (ownership.kind) {
    case "command": {
      const owner = ownership.owner;
      switch (owner.source) {
        case "built-in": {
          const entry = canonicalBuiltIn(owner.id);
          if (entry === undefined) return { _tag: "not-tooling" } as const;
          return { _tag: "built-in", commandId: owner.id, entry } as const;
        }
        case "plugin":
          return { _tag: "plugin", commandId: owner.id, token } as const;
        case "tooling":
          return routeTooling(catalog, owner.id);
        default:
          return owner satisfies never;
      }
    }
    case "alias-disabled":
      return { _tag: "alias-disabled", token } as const;
    case "reserved":
      return { _tag: "not-tooling" } as const;
    case "unowned":
      return undefined;
    default:
      return ownership satisfies never;
  }
});

export interface UnindexedTokenInput extends PluginCatalogOption {
  readonly token: string;
  /** The built-in the token runs by default, when it is a built-in alias. */
  readonly entry: BuiltInCommandEntry | undefined;
  readonly appRoot: string;
  /** The app policy the last (stale) index recorded; absent when there is no readable index. */
  readonly lastKnown: CommandAliasPolicy | undefined;
}

/** Rebuild the index, then route; `target` is the command an alias binding selected, if one did. */
export interface UnindexedRebuild {
  readonly _tag: "rebuild";
  readonly target: string | undefined;
}

/** What a policy makes of a token, without plugin metadata: a built-in, disabled, or a binding. */
const aliasIntent = (policy: CommandAliasPolicy | undefined, token: string): string => {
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
 * Route a token by one policy; `rebuild` when anything but a built-in answers it. Only the global policy
 * alone, standing in for a Landofile that won't load, routes a plugin binding without the rebuild: with
 * the app's policy, the rebuilt index routes it, after validating every app binding.
 */
const routeByPolicy = Effect.fnUntraced(function* (
  input: UnindexedTokenInput,
  policy: CommandAliasPolicy | undefined,
  layers: "app-and-global" | "global-only",
): Effect.fn.Return<ToolingRoute | UnindexedRebuild, CommandAliasConflictError | CommandAliasTargetError> {
  const { token } = input;
  const owner = builtInCommandNamespace(policy).lookup(token);
  switch (owner.kind) {
    case "command": {
      const builtIn = canonicalBuiltIn(owner.owner.id);
      if (builtIn !== undefined)
        return { _tag: "built-in", commandId: builtIn.spec.id, entry: builtIn } as const;
      break;
    }
    case "alias-disabled":
      return { _tag: "alias-disabled", token } as const;
    case "reserved":
    case "unowned":
      break;
    default:
      return owner satisfies never;
  }
  const target = policy?.custom?.[token];
  const globalBinding = policy?.globalCustom?.includes(token) === true;
  if (target === undefined || !(globalBinding || (layers === "global-only" && !target.startsWith("app:"))))
    return { _tag: "rebuild", target } as const;
  const plugins = yield* listPluginRows(input);
  if (layers === "global-only" && plugins.some((row) => row.id === target))
    return { _tag: "plugin", commandId: target, token: target } as const;
  // A global binding never selects a task, so one that reaches no command refuses without a rebuild.
  const policyError = globalBinding
    ? commandAliasRegistrationError({
        global: input.catalog?.globalAliasPolicy,
        pluginIds: plugins.map((row) => row.id),
        token,
      })
    : undefined;
  if (policyError !== undefined) return yield* Effect.fail(policyError);
  return { _tag: "rebuild", target } as const;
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
  const { readComposedAliasPolicy } = yield* Effect.promise(() => import("./composed-alias-policy"));
  const composed = yield* readComposedAliasPolicy(appRoot);
  if (composed._tag === "Success")
    return yield* routeByPolicy(input, mergeCommandAliasPolicies(global, composed.success), "app-and-global");
  // Without the Landofile, the global policy decides when the app's last known policy left this
  // token alone; otherwise the app moved it, and Lando refuses rather than guess where to.
  const lastKnown = mergeCommandAliasPolicies(global, input.lastKnown);
  const globalOnly = mergeCommandAliasPolicies(global, undefined);
  if (aliasIntent(lastKnown, token) === aliasIntent(globalOnly, token))
    return yield* routeByPolicy(input, globalOnly, "global-only");
  // A token with no built-in of its own has nothing to fall back to: the rebuild reports the load error.
  if (entry === undefined) return { _tag: "rebuild", target: lastKnown?.custom?.[token] } as const;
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
