/**
 * When a project event step that runs a Lando command needs host approval. A command needs it when it can:
 *
 * - run, build, or load code that its input or the project names, outside a container;
 * - grant trust or approval, or publish a host port;
 * - change Lando itself, its plugins, or settings that every app shares.
 *
 * `flags` needs it only when one of those flags is set, `except` unless the subcommand is one of these.
 */
type CommandApproval =
  | "never"
  | "always"
  | { readonly flags: readonly string[] }
  | { readonly except: readonly string[] };

/**
 * Every built-in and bundled plugin command an event step can run. A command missing here always asks,
 * except for an `app:<name>` that may be a task a service type adds.
 */
export const EVENT_COMMAND_APPROVAL: Readonly<Record<string, CommandApproval>> = {
  "app:agent:skills:install": "never",
  "app:agent:skills:remove": "never",
  "app:agent:skills:update": "never",
  "app:cache:refresh": "never",
  "app:check": "never",
  // Writes only this Landofile, whose host code has its own approval. `edit` runs the editor it is given.
  "app:config": { except: ["view", "get", "set", "unset", "validate", "describe"] },
  "app:config:describe": "never",
  "app:config:edit": "always",
  "app:config:explain": "never",
  "app:config:lint": "never",
  "app:config:migrate": "never",
  "app:config:set": "never",
  "app:config:translate": "never",
  "app:config:unset": "never",
  "app:config:validate": "never",
  "app:destroy": "never",
  "app:exec": "never",
  "app:includes:update": "never",
  "app:includes:verify": "never",
  "app:info": "never",
  "app:logs": "never",
  "app:open": "never",
  "app:pull": "never",
  "app:push": "never",
  "app:rebuild": "never",
  "app:remote:add": "never",
  "app:remote:env:list": "never",
  "app:remote:list": "never",
  "app:remote:remove": "never",
  "app:remote:setup": "never",
  "app:remote:test": "never",
  "app:restart": "never",
  // A target can be any loopback URL on the host.
  "app:share": { flags: ["target"] },
  "app:share:list": "never",
  "app:share:stop": "never",
  // Opens a host shell unless a service is named, and needs a terminal either way.
  "app:shell": "always",
  "app:ssh": "never",
  "app:start": "never",
  "app:stop": "never",
  "app:storage:list": "never",
  "app:storage:prune": "never",
  "app:storage:reset": "never",
  "app:trust": "always",
  "apps:gc": "never",
  "apps:list": "never",
  "apps:poweroff": "never",
  "apps:scratch:destroy": "never",
  "apps:scratch:gc": "never",
  "apps:scratch:info": "never",
  "apps:scratch:list": "never",
  "apps:scratch:logs": "never",
  // `--trust` runs a local recipe.ts on the host.
  "apps:scratch:run": { flags: ["trust"] },
  "apps:scratch:start": { flags: ["trust"] },
  "apps:scratch:stop": "never",
  "meta:bun": "always",
  "meta:config": { except: ["view", "get", "validate", "describe"] },
  "meta:doctor": { flags: ["fix"] },
  "meta:global:config": { except: ["view", "get", "validate", "describe"] },
  "meta:global:config:describe": "never",
  "meta:global:config:edit": "always",
  "meta:global:config:set": "always",
  "meta:global:config:unset": "always",
  "meta:global:config:validate": "never",
  "meta:global:destroy": "never",
  "meta:global:disable": "never",
  "meta:global:enable": "never",
  "meta:global:info": "never",
  "meta:global:list": "never",
  "meta:global:logs": "never",
  "meta:global:rebuild": "never",
  "meta:global:reconcile": "never",
  "meta:global:restart": "never",
  "meta:global:start": "never",
  "meta:global:status": "never",
  "meta:global:stop": "never",
  "meta:mcp": "always",
  "meta:plugin:add": "always",
  "meta:plugin:build": "always",
  "meta:plugin:link": "always",
  "meta:plugin:publish": "always",
  "meta:plugin:remove": "always",
  "meta:plugin:test": "always",
  "meta:plugin:trust": "always",
  "meta:plugin:trust-authoring-root": "always",
  "meta:plugin:unlink": "always",
  "meta:recipes:describe": { flags: ["trust"] },
  "meta:recipes:list": "never",
  "meta:recipes:validate": { flags: ["trust"] },
  "meta:snapshots:gc": "never",
  "meta:sources:gc": "never",
  "meta:templates:describe": "never",
  "meta:templates:list": "never",
  "meta:templates:validate": "never",
  "meta:update": "always",
  "meta:version": "never",
  "meta:x": "always",
  // Lando refuses this one in every event.
  "db:creds:apply": "never",
  "db:export": "never",
  "db:import": "never",
  "db:reset": "never",
  "db:restore": "never",
  "db:seed": "never",
  "db:snapshot": "never",
  "db:snapshots": "never",
  "db:snapshots:prune": "never",
  "github-actions:list": "never",
  "github-actions:plan": "never",
  "schedule:list": "never",
  "schedule:run": "never",
};

export interface EventCommandInput {
  readonly flags?: Readonly<Record<string, unknown>> | undefined;
  readonly args?: Readonly<Record<string, unknown>> | undefined;
  readonly raw?: readonly string[] | undefined;
}

/** Whether a listed command needs approval with this input. A value only a run can decide counts as set. */
export const commandNeedsApproval = (approval: CommandApproval, input: EventCommandInput): boolean => {
  if (typeof approval === "string") return approval === "always";
  if ("flags" in approval) return approval.flags.some((flag) => (input.flags?.[flag] ?? false) !== false);
  const subcommand = input.args?.subcommand ?? "view";
  return (input.raw ?? []).length > 0 || !approval.except.some((name) => name === subcommand);
};
