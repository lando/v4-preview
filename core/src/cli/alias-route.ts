import type { CommandAliasConflictError, CommandAliasTargetError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { type BuiltInCommandEntry, builtInCommandEntries } from "./built-in-command-registry";
import { commandAliasRegistrationError } from "./command-alias-policy";
import { type CommandCatalog, type CommandView, buildCommandCatalog } from "./command-catalog";
import type { HelpTokenResolution } from "./help-command-descriptor";
import { type PluginCommandCatalog, createPluginCommandCatalog } from "./plugin-command-catalog";
import { tokenResolution } from "./token-resolution";
import type { ToolingRoute } from "./tooling-route";

export interface PluginCatalogOption {
  /** The invocation's plugin catalog, which also carries the global alias policy. */
  readonly catalog?: PluginCommandCatalog | undefined;
}

export const canonicalBuiltIn = (commandId: string): BuiltInCommandEntry | undefined =>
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
  routeTooling: (
    catalog: CommandCatalog,
    id: string,
    resolution: HelpTokenResolution,
  ) => ToolingRoute = () => ({
    _tag: "not-tooling",
  }),
): Effect.fn.Return<ToolingRoute | undefined, CommandAliasConflictError | CommandAliasTargetError> {
  // Plugins claim only what built-ins and tooling leave, so a built-in owner needs no plugin metadata.
  const localOwner = buildCommandCatalog([], view).namespace.lookup(token);
  if (localOwner.kind === "command" && localOwner.owner.source === "built-in") {
    const entry = canonicalBuiltIn(localOwner.owner.id);
    return entry === undefined
      ? ({ _tag: "not-tooling" } as const)
      : ({
          _tag: "built-in",
          commandId: entry.spec.id,
          entry,
          resolution: tokenResolution(token, localOwner, view.policy),
          routedPolicy: { policy: view.policy },
        } as const);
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
      const resolution = tokenResolution(token, ownership, view.policy);
      switch (owner.source) {
        case "built-in": {
          const entry = canonicalBuiltIn(owner.id);
          if (entry === undefined) return { _tag: "not-tooling" } as const;
          return {
            _tag: "built-in",
            commandId: owner.id,
            entry,
            resolution,
            routedPolicy: { policy: view.policy },
          } as const;
        }
        case "plugin":
          return { _tag: "plugin", commandId: owner.id, token, resolution } as const;
        case "tooling":
          return routeTooling(catalog, owner.id, resolution);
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
