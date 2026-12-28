import type { GlobalConfig } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Effect } from "effect";

import { DEFAULT_ROUTER_DOMAIN } from "../planner/naming.ts";

/**
 * Resolve the configured router default domain, falling back to
 * {@link DEFAULT_ROUTER_DOMAIN} when `router.defaultDomain` is unset.
 */
export const readRouterDefaultDomain = (
  config: Readonly<{ readonly router?: GlobalConfig["router"] }>,
): string => config.router?.defaultDomain ?? DEFAULT_ROUTER_DOMAIN;

/**
 * Read `router.defaultDomain` from optional `ConfigService`, falling back to
 * {@link DEFAULT_ROUTER_DOMAIN} when the service is absent or load fails.
 */
export const resolveRouterDefaultDomain: Effect.Effect<string> = Effect.gen(function* () {
  const configOpt = yield* Effect.serviceOption(ConfigService);
  if (configOpt._tag === "None") return DEFAULT_ROUTER_DOMAIN;
  return yield* configOpt.value.load.pipe(Effect.map(readRouterDefaultDomain));
});
