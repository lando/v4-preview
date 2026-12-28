import { Schema } from "effect";
import { APP_ENVIRONMENT_KEY } from "./global-config-map-limits.ts";

// ============================================================================
// Host agent-context environment forwarding, shared by global config and the Landofile
// ============================================================================

// Exact names only: a pattern is how host secrets reach a container by accident.
const AgentEnvNames = Schema.Array(
  Schema.String.check(
    Schema.isPattern(APP_ENVIRONMENT_KEY, {
      message: "Use one exact environment variable name, such as CLAUDECODE. Patterns are not supported.",
    }),
  ),
);

export const AgentEnvConfig = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean).annotate({
    default: true,
    description:
      "Master switch for host agent-context env forwarding; default true (global agentEnv.enabled).",
  }),
  allow: Schema.optionalKey(AgentEnvNames).annotate({
    description:
      "Additional exact env-var names forwarded beyond the built-in agent-context allowlist (global agentEnv.allow).",
  }),
  deny: Schema.optionalKey(AgentEnvNames).annotate({
    description:
      "Built-in or allowed exact env-var names to suppress from forwarding (global agentEnv.deny).",
  }),
});
export type AgentEnvConfig = typeof AgentEnvConfig.Type;

/** An app can only narrow what the host forwards, so it has no `allow`. */
export const AppAgentEnvConfig = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Set false to stop forwarding host agent environment variables into this app's commands. True does not override a global agentEnv.enabled of false.",
  }),
  deny: Schema.optionalKey(AgentEnvNames).annotate({
    description:
      "Exact names of host agent environment variables this app never receives, added to the global agentEnv.deny.",
  }),
});
export type AppAgentEnvConfig = typeof AppAgentEnvConfig.Type;
