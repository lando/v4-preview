import type { LandofileShape, ProviderCapabilities } from "@lando/sdk/schema";
import { agentEnvPlanExtension } from "../config/agent-env-policy.ts";
import { GPG_AGENT_PLAN_EXTENSION_KEY } from "../subsystems/gpg-agent/intent.ts";
import {
  HOST_PROXY_PLAN_EXTENSION_KEY,
  hostProxyExtensionForCapabilities,
} from "../subsystems/host-proxy/plan-extension.ts";
import { SSH_AGENT_PLAN_EXTENSION_KEY, type SshAgentPlanExtension } from "../subsystems/ssh/intent.ts";

/** App-level provider extension intent: agent forwarding, host-proxy reachability, and Compose project keys. */
export const appPlanExtensions = (input: {
  readonly landofile: LandofileShape;
  readonly sshAgent: SshAgentPlanExtension;
  readonly gpgForward: boolean;
  readonly capabilities: ProviderCapabilities;
}) => {
  const { landofile } = input;
  const hostProxy = hostProxyExtensionForCapabilities(input.capabilities);
  const compose = {
    ...(landofile.configs === undefined ? {} : { configs: landofile.configs }),
    ...(landofile.secrets === undefined ? {} : { secrets: landofile.secrets }),
    ...Object.fromEntries(Object.entries(landofile).filter(([key]) => key.startsWith("x-"))),
  };
  return {
    [SSH_AGENT_PLAN_EXTENSION_KEY]: input.sshAgent,
    [GPG_AGENT_PLAN_EXTENSION_KEY]: { forward: input.gpgForward },
    ...agentEnvPlanExtension(landofile.agentEnv),
    ...(hostProxy === undefined ? {} : { [HOST_PROXY_PLAN_EXTENSION_KEY]: hostProxy }),
    ...(Object.keys(compose).length === 0 ? {} : { compose }),
  };
};
