import type { LandofileShape, ProviderCapabilities } from "@lando/sdk/schema";
import { agentEnvPlanExtension } from "../config/agent-env-policy.ts";
import { GPG_AGENT_PLAN_EXTENSION_KEY } from "../subsystems/gpg-agent/intent.ts";
import {
  HOST_PROXY_PLAN_EXTENSION_KEY,
  hostProxyExtensionForCapabilities,
  hostProxyWorkspaceReason,
} from "../subsystems/host-proxy/plan-extension.ts";
import { SSH_AGENT_PLAN_EXTENSION_KEY, type SshAgentPlanExtension } from "../subsystems/ssh/intent.ts";
import { FOLDER_NAMED_PLAN_EXTENSION_KEY } from "./naming.ts";
import {
  WORKTREE_ISOLATION_KEY,
  WORKTREE_ISOLATION_PLAN_KEY,
  type WorktreeIsolation,
} from "./worktree-isolation.ts";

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
  readonly worktreeIsolation?: WorktreeIsolation | undefined;
}) => {
  const { landofile } = input;
  const hostProxy =
    input.worktreeIsolation?.workspace === undefined
      ? hostProxyExtensionForCapabilities(input.capabilities)
      : { runLando: { availability: "unavailable" as const, reason: hostProxyWorkspaceReason } };
  const compose = {
    ...(landofile.configs === undefined ? {} : { configs: withoutContent(landofile.configs) }),
    ...Object.fromEntries(
      Object.entries(landofile).filter(([key]) => key.startsWith("x-") && key !== WORKTREE_ISOLATION_KEY),
    ),
  };
  return {
    [SSH_AGENT_PLAN_EXTENSION_KEY]: input.sshAgent,
    [GPG_AGENT_PLAN_EXTENSION_KEY]: { forward: input.gpgForward },
    ...agentEnvPlanExtension(landofile.agentEnv),
    ...(input.worktreeIsolation === undefined
      ? {}
      : { [WORKTREE_ISOLATION_PLAN_KEY]: input.worktreeIsolation }),
    ...(input.folderNamed ? { [FOLDER_NAMED_PLAN_EXTENSION_KEY]: true } : {}),
    ...(hostProxy === undefined ? {} : { [HOST_PROXY_PLAN_EXTENSION_KEY]: hostProxy }),
    ...(Object.keys(compose).length === 0 ? {} : { compose }),
  };
};
