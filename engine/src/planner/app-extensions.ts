import type { LandofileShape } from "@lando/sdk/schema";
import { agentEnvPlanExtension } from "../config/agent-env-policy.ts";
import { GPG_AGENT_PLAN_EXTENSION_KEY } from "../subsystems/gpg-agent/intent.ts";
import {
  HOST_PROXY_PLAN_EXTENSION_KEY,
  hostProxyExtensionForCapabilities,
  hostProxyWorkspaceReason,
} from "../subsystems/host-proxy/plan-extension.ts";
import { SSH_AGENT_PLAN_EXTENSION_KEY, type SshAgentPlanExtension } from "../subsystems/ssh/intent.ts";
import type { KnownEventSetResolution } from "./event-set.ts";
import { FOLDER_NAMED_PLAN_EXTENSION_KEY } from "./naming.ts";
import { WORKSPACE_LIMITS_PLAN_KEY, workspaceLimitsPlan } from "./workspace-limits.ts";
import { WORKTREE_ISOLATION_KEY, WORKTREE_ISOLATION_PLAN_KEY } from "./worktree-isolation.ts";

/** A config's text belongs only to the inline mounts its grants plan, where redaction masks it. */
const withoutContent = (configs: NonNullable<LandofileShape["configs"]>) =>
  Object.fromEntries(Object.entries(configs).map(([name, { content: _content, ...rest }]) => [name, rest]));

/** App-level provider extension intent: agent forwarding, host-proxy reachability, and Compose project keys. */
export const appPlanExtensions = (input: {
  readonly known: KnownEventSetResolution;
  readonly sshAgent: SshAgentPlanExtension;
  readonly gpgForward: boolean;
  readonly folderNamed: boolean;
}) => {
  const { landofile, isolation, includeHostProxy, workspace } = input.known;
  const { capabilities } = input.known.placement;
  const workspaceLimits = workspaceLimitsPlan(workspace?.limits, capabilities);
  const hostProxy = includeHostProxy
    ? hostProxyExtensionForCapabilities(capabilities)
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
    ...(isolation === undefined ? {} : { [WORKTREE_ISOLATION_PLAN_KEY]: isolation }),
    ...(workspaceLimits === undefined ? {} : { [WORKSPACE_LIMITS_PLAN_KEY]: workspaceLimits }),
    ...(input.folderNamed ? { [FOLDER_NAMED_PLAN_EXTENSION_KEY]: true } : {}),
    ...(hostProxy === undefined ? {} : { [HOST_PROXY_PLAN_EXTENSION_KEY]: hostProxy }),
    ...(Object.keys(compose).length === 0 ? {} : { compose }),
  };
};
