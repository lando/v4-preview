import { SshAgentTransportError } from "@lando/sdk/errors";
import { resolveSshAgentIntent, sshAgentPlanExtension } from "../subsystems/ssh/intent.ts";
import { sshAgentEligibleServices } from "../subsystems/ssh-agent/overlay.ts";
import { resolveStartAgentIntent } from "./start-agent-intent.ts";

export const resolveStartSshAgentIntent = resolveStartAgentIntent({
  label: "SSH",
  agent: "ssh",
  usesHost: (intent) => intent.mode === "host",
  error: SshAgentTransportError,
  eligibleServices: sshAgentEligibleServices,
  planExtension: sshAgentPlanExtension,
  fallbackLandofile: (extension) => ({ sshAgent: { sidecar: extension.mode !== "host" } }),
  resolveIntent: resolveSshAgentIntent,
});
