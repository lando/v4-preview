import type { LandofileShape, ProviderCapabilities } from "@lando/sdk/schema";
import { agentEnvPlanExtension } from "../config/agent-env-policy.ts";
import { GPG_AGENT_PLAN_EXTENSION_KEY } from "../subsystems/gpg-agent/intent.ts";
import {
  HOST_PROXY_PLAN_EXTENSION_KEY,
  hostProxyExtensionForCapabilities,
} from "../subsystems/host-proxy/plan-extension.ts";
import { SSH_AGENT_PLAN_EXTENSION_KEY, type SshAgentPlanExtension } from "../subsystems/ssh/intent.ts";
import { FOLDER_NAMED_PLAN_EXTENSION_KEY } from "./naming.ts";

/** A config's text belongs only to the inline mounts its grants plan, where redaction masks it. */
const withoutContent = (configs: NonNullable<LandofileShape["configs"]>) =>
  Object.fromEntries(Object.entries(configs).map(([name, { content: _content, ...rest }]) => [name, rest]));

/** App-level provider extension intent: agent forwarding, host-proxy reachability, and Compose project keys. */
export const appPlanExtensions = (input: {
  readonly landofile: LandofileShape;
  readonly sshAgent: SshAgentPlanExtension;
  readonly gpgForward: boolean;
  readonly capabilities: ProviderCapabilities;
  readonly folderNamed: boolean;
}) => {
  const { landofile } = input;
  const hostProxy = hostProxyExtensionForCapabilities(input.capabilities);
  const compose = {
    ...(landofile.configs === undefined ? {} : { configs: withoutContent(landofile.configs) }),
    ...Object.fromEntries(Object.entries(landofile).filter(([key]) => key.startsWith("x-"))),
  };
  return {
    [SSH_AGENT_PLAN_EXTENSION_KEY]: input.sshAgent,
    [GPG_AGENT_PLAN_EXTENSION_KEY]: { forward: input.gpgForward },
    ...agentEnvPlanExtension(landofile.agentEnv),
    ...(input.folderNamed ? { [FOLDER_NAMED_PLAN_EXTENSION_KEY]: true } : {}),
    ...(hostProxy === undefined ? {} : { [HOST_PROXY_PLAN_EXTENSION_KEY]: hostProxy }),
    ...(Object.keys(compose).length === 0 ? {} : { compose }),
  };
};
