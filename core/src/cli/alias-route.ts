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

/** Routing a token by who owns it under the effective alias policy, with or without a fresh index. */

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
 * owns it. Plugins only take tokens the built-in and tooling claims leave, and only custom targets
 * need plugin ids for validation, so a built-in token routes without acquiring plugin metadata.
 */
export const routeByOwnership = Effect.fnUntraced(function* (
  token: string,
  view: CommandView,
  options: PluginCatalogOption,
  routeTooling: (catalog: CommandCatalog, id: string) => ToolingRoute = () => ({ _tag: "not-tooling" }),
): Effect.fn.Return<ToolingRoute | undefined, CommandAliasConflictError | CommandAliasTargetError> {
  const local = buildCommandCatalog([], view);
  const localOwner = local.namespace.lookup(token);
  const pluginsMatter =
    Object.keys(view.policy?.custom ?? {}).length > 0 ||
    localOwner.kind !== "command" ||
    localOwner.owner.source !== "built-in";
  const plugins = pluginsMatter ? yield* listPluginRows(options) : [];
  const catalog = pluginsMatter ? buildCommandCatalog(plugins, view) : local;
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

export interface UnindexedAliasInput extends PluginCatalogOption {
  readonly token: string;
  /** The built-in the alias runs by default. */
  readonly entry: BuiltInCommandEntry;
  readonly appRoot: string;
  /** The app policy the last (stale) index recorded; absent when there is no readable index. */
  readonly lastKnown: CommandAliasPolicy | undefined;
}

/**
 * Route a built-in alias while the app's command index is missing or stale, so a `commandAliases` edit
 * takes effect on the next command without a rebuild in front of every built-in. The app's fully
 * composed policy is read read-only (no include acquisition, pin publication, or planning) and layered
 * over the global one. `rebuild` means the alias now names a task or script: rebuild, then route.
 */
/** What a policy makes of an alias token, without plugin metadata: a built-in, disabled, or a binding. */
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

/** Route an alias by one policy; `rebuild` when it names a task, script, or unknown target. */
const routeByPolicy = Effect.fnUntraced(function* (
  input: UnindexedAliasInput,
  policy: CommandAliasPolicy | undefined,
): Effect.fn.Return<ToolingRoute | { readonly _tag: "rebuild" }> {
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
  if (target !== undefined && !target.startsWith("app:")) {
    const plugins = yield* listPluginRows(input);
    if (plugins.some((row) => row.id === target))
      return { _tag: "plugin", commandId: target, token: target } as const;
  }
  return { _tag: "rebuild" } as const;
});

export const routeUnindexedAlias = Effect.fnUntraced(function* (
  input: UnindexedAliasInput,
): Effect.fn.Return<ToolingRoute | { readonly _tag: "rebuild" }, CommandAliasUnresolvedError> {
  const { token, entry, appRoot, catalog } = input;
  const global = catalog?.globalAliasPolicy;
  const { readComposedAliasPolicy } = yield* Effect.promise(() => import("./composed-alias-policy"));
  const composed = yield* readComposedAliasPolicy(appRoot);
  if (composed._tag === "Success")
    return yield* routeByPolicy(input, mergeCommandAliasPolicies(global, composed.success));
  // Without the Landofile, the global policy decides when the app's last known policy left this
  // alias alone; otherwise the app moved it, and Lando refuses rather than guess where to.
  if (aliasIntent(mergeCommandAliasPolicies(global, input.lastKnown), token) === aliasIntent(global, token))
    return yield* routeByPolicy(input, global);
  const error = composed.failure;
  const safeToken = escapeDiagnosticText(token);
  return yield* Effect.fail(
    new CommandAliasUnresolvedError({
      message: `Lando can't tell what \`lando ${safeToken}\` runs: this app's Landofile commandAliases changed it when Lando last read them, and the Landofile now fails to load. ${escapeDiagnosticText(error.message)}`,
      alias: token,
      commandId: entry.spec.id,
      loadError: {
        _tag: error._tag,
        message: error.message,
        ...(error.remediation === undefined ? {} : { remediation: error.remediation }),
      },
      remediation: `${error.remediation === undefined ? "Fix the Landofile error above." : escapeDiagnosticText(error.remediation)} To run the built-in anyway, use \`lando ${entry.spec.id}\`.`,
    }),
  );
});
