import { ConfigService } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { mergeCommandAliasPolicies } from "./alias-policy.ts";
import type { CommandAliasPolicy } from "./ownership.ts";

/** The global `commandAliases` from config, when the runtime has config. */
export const globalCommandAliasPolicy: Effect.Effect<CommandAliasPolicy | undefined> = Effect.flatMap(
  Effect.serviceOption(ConfigService),
  (config) => (Option.isSome(config) ? config.value.get("commandAliases") : Effect.succeed(undefined)),
);

/** An app's alias policy layered over the global one: the policy every surface resolves against. */
export const effectiveCommandAliasPolicy = (
  app: CommandAliasPolicy | undefined,
): Effect.Effect<CommandAliasPolicy | undefined> =>
  Effect.map(globalCommandAliasPolicy, (global) => mergeCommandAliasPolicies(global, app));
