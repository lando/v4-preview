import { AppAgentEnvConfig, type AppPlanBase } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Effect, Option, Schema } from "effect";
import { HostExecutionDefaults } from "../services/host-execution-context.ts";
import {
  type AgentEnvPolicy,
  type HostEnv,
  isAgentEnvForwardingDisabled,
  resolveAgentEnvAllowlist,
  resolveForwardedAgentEnvNames,
} from "./agent-env.ts";

/** The app only narrows global policy: either side turns forwarding off, and both deny lists apply. */
const readPolicy = Effect.fnUntraced(function* (
  app: AppAgentEnvConfig | undefined,
): Effect.fn.Return<AgentEnvPolicy, never, ConfigService> {
  const configService = yield* ConfigService;
  const global = yield* configService.get("agentEnv");
  return {
    enabled: global?.enabled !== false && app?.enabled !== false,
    allow: global?.allow ?? [],
    deny: [...(global?.deny ?? []), ...(app?.deny ?? [])],
  };
});

export const resolveAgentEnvForwardAllowlist = (
  landofileAgentEnv: AppAgentEnvConfig | undefined,
  hostEnv: HostEnv,
): Effect.Effect<ReadonlyArray<string>, never, ConfigService> =>
  readPolicy(landofileAgentEnv).pipe(Effect.map((policy) => resolveAgentEnvAllowlist(policy, hostEnv)));

const AGENT_ENV_PLAN_EXTENSION_KEY = "@lando/core/agent-env";

/** The app's own policy, recorded so event steps run from a plan apply it too. */
export const agentEnvPlanExtension = (agentEnv: AppAgentEnvConfig | undefined) =>
  agentEnv === undefined ? {} : { [AGENT_ENV_PLAN_EXTENSION_KEY]: agentEnv };

/** The allowlist for a command run from a plan. Without config to read, nothing is forwarded. */
export const resolvePlanAgentEnvAllowlist = Effect.fnUntraced(function* (
  plan: Pick<AppPlanBase, "extensions">,
) {
  const config = yield* Effect.serviceOption(ConfigService);
  if (Option.isNone(config)) return [];
  const app = plan.extensions[AGENT_ENV_PLAN_EXTENSION_KEY];
  return yield* resolveAgentEnvForwardAllowlist(
    app === undefined ? undefined : Schema.decodeUnknownSync(AppAgentEnvConfig)(app),
    (yield* HostExecutionDefaults)?.env ?? process.env,
  ).pipe(Effect.provideService(ConfigService, config.value));
});

export interface AgentEnvAudit {
  readonly enabled: boolean;
  readonly forwarded: ReadonlyArray<string>;
}

export const resolveAgentEnvAudit = (
  landofileAgentEnv: AppAgentEnvConfig | undefined,
  hostEnv: HostEnv,
): Effect.Effect<AgentEnvAudit, never, ConfigService> =>
  readPolicy(landofileAgentEnv).pipe(
    Effect.map((policy) => ({
      enabled: !isAgentEnvForwardingDisabled(policy, hostEnv),
      forwarded: resolveForwardedAgentEnvNames(policy, hostEnv),
    })),
  );
