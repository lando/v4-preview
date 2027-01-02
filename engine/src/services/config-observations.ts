import { type ColdConfigSnapshot, resolveHostHome } from "@lando/paths";
import { Context, Effect, Option } from "effect";
import type { ConfigDecoderInputs } from "../config/config-command-ids.ts";
import type { GlobalConfigSnapshot } from "./config.ts";

// Reading the captured source policy must not initialize command or plugin discovery.
export class GlobalConfigSources extends Context.Service<
  GlobalConfigSources,
  ConfigDecoderInputs & {
    readonly snapshot?: typeof GlobalConfigSnapshot.Service;
    readonly coldConfig?: ColdConfigSnapshot;
  }
>()("@lando/engine/GlobalConfigSources") {}

export interface HostConfigReadPolicy {
  /** Environment for overrides and `${VAR}` expansion; empty when the runtime disables environment sources. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  /** False when the runtime disables user configuration files. */
  readonly user: boolean;
}

/** How host-side readers of user tool configuration honor this runtime's configuration-source policy. */
export const hostConfigReadPolicy: Effect.Effect<HostConfigReadPolicy | undefined> = Effect.gen(function* () {
  const captured = yield* Effect.serviceOption(GlobalConfigSources);
  if (Option.isNone(captured)) return undefined;
  const { env, sources, rootOverrides } = captured.value;
  return {
    env: sources.env ? env : {},
    home: resolveHostHome({ ...rootOverrides, env: rootOverrides?.env ?? env }),
    user: sources.user,
  };
});

/** `env` as proxy and CA resolution may read it: empty when the runtime disables environment sources. */
export const trustEnvironment = Effect.fnUntraced(function* (
  env: Readonly<Record<string, string | undefined>>,
) {
  const captured = yield* Effect.serviceOption(GlobalConfigSources);
  return Option.isSome(captured) && !captured.value.sources.env ? {} : env;
});
